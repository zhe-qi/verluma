import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { resolve } from 'node:path'
import process from 'node:process'

import { publishDevApi } from '../../../scripts/dev/api-endpoint.ts'
import type * as serverModule from './composition/server.ts'
import { closeDevListeners, listenDevApi, localDevUrl } from './dev-listener.ts'
import type * as devAppModule from './http/dev-app.ts'
import type * as envModule from './infra/env.ts'
import { resolveWorkspacePath } from './shared/workspace-path.ts'
import type * as captchaStubModule from './testing/stubs/captcha.stub.ts'
import type * as hatchetStubModule from './testing/stubs/hatchet.stub.ts'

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
  process.env.HATCHET_CLIENT_LOG_LEVEL ??= 'WARN'
  const session = process.env.VERLUMA_DEV_SESSION
  const [{ createServer: createViteServer, isRunnableDevEnvironment }, { verlumaRegistryPlugin }] =
    await Promise.all([import('vite'), import('@verluma/registry-plugin/vite')])
  const vite = await createViteServer({
    root: resolve(import.meta.dirname, '..'),
    configFile: false,
    envDir: false,
    appType: 'custom',
    plugins: [verlumaRegistryPlugin({ rootDir: resolve(import.meta.dirname, '../../..') })],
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
    const { parseEnv } = await runner.import<typeof envModule>('/src/infra/env.ts')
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

    const env = parseEnv()
    if (session && env.APP_ROLE === 'worker') {
      throw new Error('同时启动 API 和管理台需要设置 APP_ROLE=all 或 APP_ROLE=api')
    }
    let routeRequest: RequestListener = (_req, res) => {
      res.writeHead(503).end()
    }
    let activateHttp: (() => void) | undefined
    const createListener = () =>
      createServer({ requestTimeout: 30_000 }, (req, res) => routeRequest(req, res)).setTimeout(
        60_000,
      )
    const listener = createListener()
    const loopback = createListener()
    await using listeners = new AsyncDisposableStack()
    listeners.defer(() => closeDevListeners(listener, loopback))
    const endpoint =
      env.APP_ROLE === 'worker'
        ? undefined
        : await listenDevApi(listener, loopback, env.APP_HOST, env.APP_PORT)
    if (endpoint && endpoint.port !== env.APP_PORT) {
      vite.config.logger.info(`[API] 端口 ${env.APP_PORT} 已占用，使用 ${endpoint.origin}`)
      process.env.APP_PORT = String(endpoint.port)
      for (const key of ['APP_PUBLIC_URL', 'BETTER_AUTH_URL'] as const) {
        process.env[key] = localDevUrl(env[key], env.APP_PORT, endpoint.port, env.APP_HOST)
      }
    }
    const devLayerOptions = {
      ...(env.HATCHET_PROVIDER === 'stub'
        ? {
            hatchetLayer: (
              await runner.import<typeof hatchetStubModule>('/src/testing/stubs/hatchet.stub.ts')
            ).hatchetLayerStub(),
          }
        : {}),
      ...(env.CAPTCHA_PROVIDER === 'stub'
        ? {
            captchaLayer: (
              await runner.import<typeof captchaStubModule>('/src/testing/stubs/captcha.stub.ts')
            ).captchaLayerStub(),
          }
        : {}),
    }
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
        try {
          activateHttp = () => {
            routeRequest = (req, res) => current.route(req, res)
          }
          if (endpoint) {
            // 先撤下代理地址，再关闭监听器，避免停机期间凭证被转发给接手端口的程序。
            listeners.defer(await publishDevApi(endpoint.origin, session))
          }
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
          const closed = listeners.disposeAsync()
          await updates
          await Promise.all([closed, current.close(), ...retiring])
        }
      },
      {
        drainDelayMs: 0,
        layerOptions: devLayerOptions,
        onStage: (stage) => {
          // 等运行时和内嵌 Worker 完成启动，再让请求进入 Fastify。
          if (stage === 'started') {
            activateHttp?.()
          }
        },
      },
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
