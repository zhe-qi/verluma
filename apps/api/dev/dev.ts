import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { globSync, watch } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { dirname, resolve, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { Deferred, Effect, Exit, Queue, Ref, Scope } from 'effect'

import { publishDevApi } from '../../../scripts/dev/api-endpoint.ts'
import type * as serverModule from '../src/composition/server.ts'
import type * as eventsModule from '../src/infra/dev-events.ts'
import type * as envModule from '../src/infra/env.ts'
import { resolveWorkspacePath } from '../src/shared/workspace-path.ts'
import type * as captchaStubModule from '../src/testing/stubs/captcha.stub.ts'
import type * as devAppModule from './dev-app.ts'
import { listenDevApi, localDevUrl } from './dev-listener.ts'
import type * as embeddedModule from './hatchet-embedded.ts'
import type * as liteInfraModule from './lite-infra.ts'

const restart = 'restart'
const stop = 'stop'
const serveFlag = '--serve'
const envFile = resolveWorkspacePath('.env')

// 子进程退出后 Vite 也停止监听。仅在等待恢复期间接管源码和环境文件。
function waitForRecovery(delay: number | undefined, stopSignal: AbortSignal) {
  return new Promise<void>((resolveWait) => {
    const controller = new AbortController()
    const { signal } = controller
    const resume = () => {
      controller.abort()
      clearTimeout(timer)
      resolveWait()
    }
    const timer = delay === undefined ? undefined : setTimeout(resume, delay)
    stopSignal.addEventListener('abort', resume, { once: true, signal })
    const root = dirname(envFile)
    const onError = (error: Error) => {
      process.stderr.write(`[API] 恢复监听失败：${error.message}\n`)
    }
    watch(root, { signal }, (_, file) => {
      if (file === '.env') {
        resume()
      }
    }).on('error', onError)
    for (const path of globSync(['apps/api/src', 'apps/api/dev', 'libs/*/src'], { cwd: root })) {
      watch(resolve(root, path), { recursive: true, signal }, resume).on('error', onError)
    }
  })
}

const runChild = Effect.fnUntraced(function* (activeChildRef: Ref.Ref<ChildProcess | undefined>) {
  const child = fork(import.meta.filename, [serveFlag], {
    execArgv: [...process.execArgv, `--env-file-if-exists=${envFile}`],
  })
  const reload = yield* Ref.make(false)
  let readyAt: number | undefined
  const onMessage = (message: unknown) => {
    if (message === 'ready') {
      readyAt = performance.now()
    }
    if (message === restart) {
      Effect.runSync(Ref.set(reload, true))
    }
  }
  child.on('message', onMessage)
  yield* Ref.set(activeChildRef, child)
  const [code, signal] = yield* Effect.ensuring(
    Effect.promise(() => once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>),
    Effect.sync(() => {
      child.off('message', onMessage)
    }),
  )
  return { code, signal, readyAt, reload: yield* Ref.get(reload) } as const
})

const supervise = Effect.scoped(
  Effect.gen(function* () {
    const stopping = new AbortController()
    const isStopping = () => stopping.signal.aborted
    const activeChildRef = yield* Ref.make<ChildProcess | undefined>(undefined)

    const shutdown = () => {
      Effect.runSync(
        Effect.gen(function* () {
          stopping.abort()
          const child = yield* Ref.get(activeChildRef)
          if (child?.connected) {
            child.send(stop, () => {})
          }
        }),
      )
    }

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.on('SIGINT', shutdown)
        process.on('SIGTERM', shutdown)
      }),
      () =>
        Effect.sync(() => {
          process.off('SIGINT', shutdown)
          process.off('SIGTERM', shutdown)
        }),
    )

    // 同一个端口只允许一个 API 子进程持有。
    const delays = [1000, 2000, 4000]
    let failures = 0
    do {
      const { code, signal, reload, readyAt } = yield* runChild(activeChildRef)
      yield* Ref.set(activeChildRef, undefined)
      if (isStopping()) {
        return 0
      }
      if (reload) {
        failures = 0
        continue
      }
      if (code === 0) {
        return 0
      }
      if (readyAt !== undefined && performance.now() - readyAt >= 30000) {
        failures = 0
      }
      const delay = delays.at(failures)
      process.stderr.write(
        `[API] 进程异常退出（${signal ?? code}），` +
          (delay === undefined
            ? '自动重试已暂停，保存源码或 .env 后重启'
            : `${delay / 1000} 秒后重试`) +
          '\n',
      )
      yield* Effect.promise(() => waitForRecovery(delay, stopping.signal))
      failures = delay === undefined ? 0 : failures + 1
    } while (!isStopping())
    return 0
  }),
)

const serve = Effect.scoped(
  Effect.gen(function* () {
    process.env.NODE_ENV ??= 'development'
    process.env.HATCHET_CLIENT_LOG_LEVEL ??= 'WARN'
    const session = process.env.VERLUMA_DEV_SESSION

    const [
      { createServer: createViteServer, isRunnableDevEnvironment },
      { verlumaRegistryPlugin },
    ] = yield* Effect.all(
      [
        Effect.promise(() => import('vite')),
        Effect.promise(() => import('@verluma/registry-plugin/vite')),
      ],
      { concurrency: 2 },
    )

    const vite = yield* Effect.acquireRelease(
      Effect.promise(() =>
        createViteServer({
          root: resolve(import.meta.dirname, '..'),
          configFile: false,
          envDir: false,
          appType: 'custom',
          plugins: [verlumaRegistryPlugin({ rootDir: resolve(import.meta.dirname, '../../..') })],
          // 数据库注释包与 PGlite WASM 均依赖原生文件路径加载，交给 Node 解析。
          ssr: { external: ['@verluma/db-comments', '@electric-sql/pglite', '@verluma/runtime'] },
          server: { middlewareMode: true, ws: false },
        }),
      ),
      (server) =>
        Effect.tryPromise({ try: () => server.close(), catch: () => undefined }).pipe(
          Effect.ignore,
        ),
    )

    const stoppingRef = yield* Ref.make(false)
    const shutdown = () => {
      Effect.runSync(Ref.set(stoppingRef, true))
      process.emit('SIGTERM', 'SIGTERM')
    }
    const onMessage = (message: unknown) => {
      if (message === stop) {
        shutdown()
      }
    }

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.on('message', onMessage)
        process.on('disconnect', shutdown)
      }),
      () =>
        Effect.sync(() => {
          process.off('disconnect', shutdown)
          process.off('message', onMessage)
          if (process.connected) {
            process.disconnect?.()
          }
        }),
    )

    const environment = vite.environments.ssr
    if (!isRunnableDevEnvironment(environment)) {
      return yield* Effect.fail(new Error('Vite SSR 环境无法运行 API 模块'))
    }

    const { runner } = environment
    if (session && process.env.VERLUMA_DEV_SOCKET && process.env.NODE_ENV === 'development') {
      const events = yield* Effect.promise(() =>
        runner.import<typeof eventsModule>('/src/infra/dev-events.ts'),
      )
      yield* Effect.acquireRelease(Effect.sync(events.connectDevEvents), (close) =>
        Effect.sync(() => {
          close?.()
        }),
      )
    }
    const requestRestart = () => {
      if (Effect.runSync(Ref.get(stoppingRef))) {
        return
      }
      vite.config.logger.info('[API] 运行时文件已更新，正在重启')
      process.send?.(restart, () => {})
      shutdown()
    }
    // 运行时库由 Node 加载，改动后重启子进程以刷新模块缓存。
    const runtimeDir = dirname(fileURLToPath(import.meta.resolve('@verluma/runtime')))
    vite.watcher.add([envFile, runtimeDir])
    vite.watcher.on('all', (_, file) => {
      const path = resolve(file)
      if (path === envFile || path === runtimeDir || path.startsWith(runtimeDir + sep)) {
        requestRestart()
      }
    })

    const [{ runServer }, { parseEnv }, { createDevApp, watchDevApp }, liteInfra] =
      yield* Effect.all(
        [
          Effect.promise(() => runner.import<typeof serverModule>('/src/composition/server.ts')),
          Effect.promise(() => runner.import<typeof envModule>('/src/infra/env.ts')),
          Effect.promise(() => runner.import<typeof devAppModule>('/dev/dev-app.ts')),
          process.env.VERLUMA_DEV_LITE === '1' || process.env.VERLUMA_DEV_LITE === 'true'
            ? Effect.promise(() => runner.import<typeof liteInfraModule>('/dev/lite-infra.ts'))
            : Effect.succeed(undefined),
        ],
        { concurrency: 4 },
      )
    if (yield* Ref.get(stoppingRef)) {
      return
    }

    if (liteInfra) {
      yield* Effect.try({
        try: () => liteInfra.applyLiteEnvDefaults(),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      })
    }

    const embedded = liteInfra
      ? undefined
      : yield* Effect.promise(() =>
          runner.import<typeof embeddedModule>('/dev/hatchet-embedded.ts'),
        )
    embedded?.selectDevHatchet(process.env)

    let latestApp = createDevApp
    const updateQueue = yield* Queue.unbounded<typeof createDevApp>()
    watchDevApp((createApp) => {
      latestApp = createApp
      Queue.offerUnsafe(updateQueue, createApp)
    }, requestRestart)

    const env = parseEnv()
    if (session && env.APP_ROLE === 'worker') {
      return yield* Effect.fail(
        new Error('同时启动 API 和管理台需要设置 APP_ROLE=all 或 APP_ROLE=api'),
      )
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

    const httpScope = yield* Effect.acquireRelease(Scope.make('sequential'), (scope, exit) =>
      Scope.close(scope, exit).pipe(Effect.ignore),
    )

    const endpoint =
      env.APP_ROLE === 'worker'
        ? undefined
        : yield* listenDevApi(listener, loopback, env.APP_HOST, env.APP_PORT).pipe(
            Scope.provide(httpScope),
          )
    if (endpoint && endpoint.port !== env.APP_PORT) {
      vite.config.logger.info(`[API] 端口 ${env.APP_PORT} 已占用，使用 ${endpoint.origin}`)
      process.env.APP_PORT = String(endpoint.port)
      for (const key of ['APP_PUBLIC_URL', 'BETTER_AUTH_URL'] as const) {
        process.env[key] = localDevUrl(env[key], env.APP_PORT, endpoint.port, env.APP_HOST)
      }
    }

    const liteBundle = liteInfra
      ? yield* liteInfra.acquireLiteInfra({
          getPublicUrl: () => process.env.APP_PUBLIC_URL ?? env.APP_PUBLIC_URL,
          signingSecret: env.BETTER_AUTH_SECRET,
        })
      : undefined

    const devLayerOptions = {
      ...liteBundle?.layerOptions,
      ...(embedded && env.HATCHET_PROVIDER === 'embedded'
        ? {
            hatchetLayer: embedded.embeddedHatchetLayer(resolveWorkspacePath('.cache/dev-hatchet')),
          }
        : {}),
      ...(!liteBundle && env.CAPTCHA_PROVIDER === 'stub'
        ? {
            captchaLayer: (yield* Effect.promise(() =>
              runner.import<typeof captchaStubModule>('/src/testing/stubs/captcha.stub.ts'),
            )).captchaLayerStub(),
          }
        : {}),
    }

    if (liteBundle && liteInfra) {
      process.stdout.write(
        `[dev:lite] 免 Docker 模式 | 后台任务、导入导出和打印已关闭 | 业务库 PGlite | 内存共享状态（仅开发） | 数据目录 ${liteBundle.dataDir}${liteBundle.seededOnBoot ? ' | 已灌入演示种子，请使用管理台预填的演示账号' : ' | 已加载既有本地数据'}\n`,
      )
    }

    if (yield* Ref.get(stoppingRef)) {
      return
    }
    yield* Effect.promise(() =>
      runServer(
        (options) =>
          Effect.runPromise(
            Effect.gen(function* () {
              const openApp = Effect.fnUntraced(function* (createApp: typeof createDevApp) {
                const app = yield* Effect.tryPromise(() =>
                  createApp(options, liteBundle?.registerHttpRoutes),
                )
                let requests = 0
                const drained = yield* Deferred.make<void>()
                const route: RequestListener = (request, response) => {
                  requests++
                  response.once('close', () => {
                    requests--
                    if (requests === 0) {
                      Deferred.doneUnsafe(drained, Exit.void)
                    }
                  })
                  app.routing(request, response)
                }
                const close = Effect.gen(function* () {
                  if (requests > 0) {
                    yield* Deferred.await(drained)
                  }
                  yield* Effect.tryPromise(() => app.close())
                })
                return { route, close } as const
              })

              const initialApp = latestApp
              let current = yield* openApp(initialApp)
              yield* Scope.provide(httpScope)(
                Effect.addFinalizer(() => current.close.pipe(Effect.ignore)),
              )

              activateHttp = () => {
                routeRequest = (req, res) => current.route(req, res)
              }

              if (endpoint) {
                // 先撤下代理地址，再关闭监听器，避免停机期间凭证被转发给接手端口的程序。
                const unpublish = yield* Effect.promise(() =>
                  publishDevApi(endpoint.origin, session),
                )
                yield* Scope.provide(httpScope)(
                  Effect.addFinalizer(() =>
                    Effect.tryPromise({ try: () => unpublish(), catch: () => undefined }).pipe(
                      Effect.ignore,
                    ),
                  ),
                )
              }

              const report = (error: unknown) => {
                vite.config.logger.error(
                  `[API] 热更新失败：${error instanceof Error ? error.message : String(error)}`,
                )
              }

              yield* Effect.forever(
                Effect.gen(function* () {
                  const createApp = yield* Queue.take(updateQueue)
                  if (yield* Ref.get(stoppingRef)) {
                    return
                  }
                  const next = yield* openApp(createApp)
                  const previous = current
                  current = next
                  yield* previous.close.pipe(
                    Effect.catch((error) => Effect.sync(() => report(error))),
                    Effect.forkIn(httpScope),
                  )
                  vite.config.logger.info('[API] 热更新完成')
                }).pipe(Effect.catch((error) => Effect.sync(() => report(error)))),
              ).pipe(Effect.forkIn(httpScope))

              if (initialApp !== latestApp) {
                yield* Queue.offer(updateQueue, latestApp)
              }

              return () => {
                Effect.runSync(Ref.set(stoppingRef, true))
                return Effect.runPromise(Scope.close(httpScope, Exit.void))
              }
            }),
          ),
        {
          drainDelayMs: 0,
          parallelDevStartup: true,
          layerOptions: devLayerOptions,
          onStage: (stage) => {
            // 等运行时和内嵌 Worker 完成启动，再让请求进入 Fastify。
            if (stage === 'started') {
              activateHttp?.()
              process.send?.('ready', () => {})
            }
          },
        },
      ),
    )
  }),
)

const runSupervise = supervise.pipe(
  Effect.tap((code) =>
    Effect.sync(() => {
      process.exitCode = code
    }),
  ),
  Effect.asVoid,
)

const main = Effect.suspend(() => (process.argv[2] === serveFlag ? serve : runSupervise))

await Effect.runPromise(main)
