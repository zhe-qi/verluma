import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { resolve } from 'node:path'
import process from 'node:process'

import type * as serverModule from './composition/server.ts'
import type * as devAppModule from './http/dev-app.ts'
import { resolveWorkspacePath } from './shared/workspace-path.ts'

const restart = 'restart'
const stop = 'stop'
const serveFlag = '--serve'
const envFile = resolveWorkspacePath('.env')

async function supervise() {
  let child: ReturnType<typeof fork>
  const shutdownState = { stopping: false }
  const shutdown = () => {
    shutdownState.stopping = true
    if (child.connected) {
      child.send(stop, () => {})
    }
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  try {
    for (;;) {
      const childState = { reload: false }
      child = fork(import.meta.filename, [serveFlag], {
        execArgv: [...process.execArgv, `--env-file-if-exists=${envFile}`],
      })
      child.on('message', (message) => {
        if (message === restart) {
          childState.reload = true
        }
      })
      // 同一个端口只允许一个 API 子进程持有。
      // eslint-disable-next-line no-await-in-loop
      const [code, signal] = await once(child, 'exit')
      if (!childState.reload || shutdownState.stopping) {
        return code ?? (signal === 'SIGINT' ? 130 : 1)
      }
    }
  } finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
  }
}

async function serve() {
  const { createServer: createViteServer, isRunnableDevEnvironment } = await import('vite')
  const vite = await createViteServer({
    root: resolve(import.meta.dirname, '..'),
    configFile: false,
    envDir: false,
    appType: 'custom',
    // 数据库注释包的 CLI 通过文件路径加载模块，交给 Node 解析。
    ssr: { external: ['@verluma/db-comments'] },
    server: { middlewareMode: true, ws: false },
  })
  const shutdownState = { stopping: false }
  const shutdown = () => {
    shutdownState.stopping = true
    process.emit('SIGTERM', 'SIGTERM')
  }
  const onMessage = (message: unknown) => {
    if (message === stop) {
      shutdown()
    }
  }
  process.on('message', onMessage)
  process.on('disconnect', shutdown)
  try {
    const environment = vite.environments.ssr
    if (!isRunnableDevEnvironment(environment)) {
      throw new Error('Vite SSR 环境无法运行 API 模块')
    }

    const { runner } = environment
    const requestRestart = () => {
      if (shutdownState.stopping) {
        return
      }
      vite.config.logger.info('[API] 运行时文件已更新，正在重启')
      process.send?.(restart, () => {})
      shutdown()
    }
    vite.watcher.add(envFile)
    vite.watcher.on('all', (_, file) => {
      if (resolve(file) === envFile) {
        requestRestart()
      }
    })

    const { runServer } = await runner.import<typeof serverModule>('/src/composition/server.ts')
    const { createDevApp, watchDevApp } =
      await runner.import<typeof devAppModule>('/src/http/dev-app.ts')
    if (shutdownState.stopping) {
      return
    }

    let latestApp = createDevApp
    let applyUpdate: ((createApp: typeof createDevApp) => void) | undefined
    watchDevApp((createApp) => {
      latestApp = createApp
      applyUpdate?.(createApp)
    }, requestRestart)

    await runServer(
      async (options) => {
        const openApp = async (createApp: typeof createDevApp) => {
          const app = await createApp(options)
          let requests = 0
          let drained: (() => void) | undefined
          const route: RequestListener = (request, response) => {
            requests++
            response.once('close', () => {
              requests--
              if (requests === 0) {
                drained?.()
              }
            })
            app.routing(request, response)
          }
          return {
            route,
            async close() {
              if (requests > 0) {
                await new Promise<void>((resolve) => {
                  drained = resolve
                })
              }
              await app.close()
            },
          }
        }

        const initialApp = latestApp
        let current = await openApp(initialApp)
        const listener = createServer({ requestTimeout: 30_000 }, (req, res) =>
          current.route(req, res),
        )
        listener.setTimeout(60_000)
        try {
          listener.listen(options.env.APP_PORT, options.env.APP_HOST)
          await once(listener, 'listening')
        } catch (error) {
          await current.close()
          throw error
        }

        const retiring = new Set<Promise<void>>()
        const report = (error: unknown) => {
          vite.config.logger.error(
            `[API] 热更新失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
        let updates = Promise.resolve()
        applyUpdate = (createApp) => {
          updates = updates
            .then(async () => {
              if (shutdownState.stopping) {
                return
              }
              const next = await openApp(createApp)
              const previous = current
              current = next
              const closing = previous
                .close()
                .catch(report)
                .finally(() => retiring.delete(closing))
              retiring.add(closing)
              vite.config.logger.info('[API] 热更新完成')
            })
            .catch(report)
        }
        if (initialApp !== latestApp) {
          applyUpdate(latestApp)
        }

        return async () => {
          shutdownState.stopping = true
          const closed = new Promise<void>((resolve, reject) => {
            listener.close((error) => (error ? reject(error) : resolve()))
          })
          await updates
          await Promise.all([closed, current.close(), ...retiring])
        }
      },
      { drainDelayMs: 0 },
    )
  } finally {
    process.off('disconnect', shutdown)
    process.off('message', onMessage)
    await vite.close()
    if (process.connected) {
      process.disconnect?.()
    }
  }
}

if (process.argv[2] === serveFlag) {
  await serve()
} else {
  process.exitCode = await supervise()
}
