import process from 'node:process'

import { Context, Effect, Layer } from 'effect'
import { z } from 'zod'

import {
  HealthRegistry,
  ShutdownController,
  WideEventSink,
  bootstrap,
  withWideEvent,
  type BootstrapOptions,
  type RuntimeServices,
} from '@verluma/runtime'

import { type CreateHttpAppOptions } from '../http/app.ts'
import { formatStartupBanner } from '../http/banner.ts'
import { AuthService } from '../infra/auth.layer.ts'
import { parseEnv } from '../infra/env.ts'
import { RedisService } from '../infra/redis.layer.ts'
import { WebhookService } from '../infra/webhook.layer.ts'
import { acquireCoreAppRuntime, startAppWorker } from '../runtime.ts'

// Zod 全局校验错误默认输出中文，供 oRPC/OpenAPI 校验失败时回传给管理端展示。
z.config(z.locales.zhCN())

export type HttpStarter = (
  options: Omit<CreateHttpAppOptions, 'routers'>,
) => Promise<() => Promise<void>>

/**
 * 构建生产/开发服务器 Effect Layer（支持 `APP_ROLE=all|api|worker`）：
 * - `all`：同一进程内依次启动 Fastify HTTP + 内嵌 Hatchet Worker（本地单进程开箱即用）；
 * - `api`：仅启动 Fastify HTTP 入口；
 * - `worker`：仅启动 Hatchet Worker（也可直接运行独立入口 `worker.ts`）；
 * 全部资源绑定 `Scope`，由 `bootstrap` 负责 `SIGTERM` 拓扑逆序优雅停机。
 */
function buildServerLayer(startHttp: HttpStarter): Layer.Layer<never, Error, RuntimeServices> {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const startedAtMs = performance.now()
      const env = yield* Effect.try({
        try: () => parseEnv(),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      })
      const health = yield* HealthRegistry
      const shutdown = yield* ShutdownController
      const runtime = yield* acquireCoreAppRuntime(env, { health })

      const services = yield* runtime.contextEffect
      const wideEventSink = Context.get(services, WideEventSink)

      if (env.APP_ROLE === 'worker') {
        yield* startAppWorker({ env, runtime, wideEventSink, health })
        yield* Effect.sync(() => {
          process.stdout.write(
            `\n✓ Verluma Worker 已启动 | env=${env.NODE_ENV} | role=worker | hatchet=${env.HATCHET_PROVIDER}${env.HATCHET_DASHBOARD_URL.length > 0 ? ` | dashboard=${env.HATCHET_DASHBOARD_URL}` : ''}\n\n`,
          )
        })
        return
      }

      const redis = Context.get(services, RedisService)
      const webhook = Context.get(services, WebhookService)
      const auth = Context.get(services, AuthService)
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            startHttp({
              env,
              health,
              shutdown,
              wideEventSink,
              auth,
              effectRuntime: runtime,
              ...(redis.rawClient !== undefined ? { rateLimitRedis: redis.rawClient } : {}),
              onWebhook: (params) => {
                const effect = webhook.handleIncoming(params)
                return runtime.runPromise(
                  params.wideEvent ? withWideEvent(params.wideEvent, effect) : effect,
                )
              },
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
        (close) => Effect.tryPromise(close).pipe(Effect.ignore),
      )

      if (env.APP_ROLE === 'all') {
        yield* startAppWorker({ env, runtime, wideEventSink, health })
      }

      const listenUrl = `http://${env.APP_HOST === '0.0.0.0' ? 'localhost' : env.APP_HOST}:${env.APP_PORT}`
      yield* Effect.sync(() => {
        process.stdout.write(
          formatStartupBanner({
            env: env.NODE_ENV,
            role: env.APP_ROLE,
            listenUrl,
            docsEnabled: env.NODE_ENV !== 'production',
            startupMs: Math.round(performance.now() - startedAtMs),
            hatchet: {
              provider: env.HATCHET_PROVIDER,
              ...(env.HATCHET_DASHBOARD_URL.length > 0
                ? { dashboardUrl: env.HATCHET_DASHBOARD_URL }
                : {}),
            },
          }),
        )
      })
    }),
  )
}

export function runServer(startHttp: HttpStarter, options?: BootstrapOptions): Promise<void> {
  return bootstrap(buildServerLayer(startHttp), options)
}
