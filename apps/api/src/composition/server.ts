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
import { AuthService } from '../infra/auth.layer.ts'
import { isProduction, parseEnv } from '../infra/env.ts'
import { RedisService } from '../infra/redis.layer.ts'
import { WebhookService } from '../infra/webhook.layer.ts'
import { acquireCoreAppRuntime, startAppWorker } from '../runtime.ts'
import { type CoreAppLayerOptions } from './layers.ts'

// Zod 全局校验错误默认输出中文，供 oRPC/OpenAPI 校验失败时回传给管理端展示。
z.config(z.locales.zhCN())

export type HttpStarter = (
  options: Omit<CreateHttpAppOptions, 'routers'>,
) => Promise<() => Promise<void>>

/**
 * 构建生产/开发服务器 Effect Layer（支持 `APP_ROLE=all|api|worker`）：
 * - `all`：同一进程内启动 Fastify HTTP + 内嵌 Hatchet Worker（本地单进程开箱即用）；
 * - `api`：仅启动 Fastify HTTP 入口；
 * - `worker`：仅启动 Hatchet Worker（也可直接运行独立入口 `worker.ts`）；
 * 全部资源绑定 `Scope`，由 `bootstrap` 负责 `SIGTERM` 拓扑逆序优雅停机。
 */
export interface ServerBootstrapOptions extends BootstrapOptions {
  /** 开发监听器在 started 前只返回 503，允许 HTTP 与 Worker 并行准备。 */
  readonly parallelDevStartup?: boolean
  /** 仅限本地开发入口按需覆盖底层基础设施 Layer（如无容器开发态的 Captcha/Hatchet Stub）。 */
  readonly layerOptions?: Omit<CoreAppLayerOptions, 'health'>
}

function buildServerLayer(
  startHttp: HttpStarter,
  parallelDevStartup: boolean,
  layerOptions?: Omit<CoreAppLayerOptions, 'health'>,
): Layer.Layer<never, Error, RuntimeServices> {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const startedAtMs = performance.now()
      const env = yield* Effect.try({
        try: () => parseEnv(),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      })
      const health = yield* HealthRegistry
      const shutdown = yield* ShutdownController
      const runtime = yield* acquireCoreAppRuntime(env, { ...layerOptions, health })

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
      const http = Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            startHttp({
              env,
              health,
              shutdown,
              wideEventSink,
              auth,
              effectRuntime: runtime,
              ...(redis.postgres ? { rateLimitPostgres: redis.postgres.rateLimit } : {}),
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
        // 忽略原因：释放阶段的关闭异常不能覆盖服务退出原因。
        (close) => Effect.tryPromise(close).pipe(Effect.ignore),
      )

      if (env.APP_ROLE === 'all' && parallelDevStartup && env.NODE_ENV === 'development') {
        yield* Effect.all([http, startAppWorker({ env, runtime, wideEventSink, health })], {
          concurrency: 2,
          discard: true,
        })
      } else {
        yield* http
        if (env.APP_ROLE === 'all') {
          yield* startAppWorker({ env, runtime, wideEventSink, health })
        }
      }

      yield* Effect.sync(() => {
        const elapsedMs = Math.round(performance.now() - startedAtMs)
        process.stdout.write(`Verluma API 已启动 ${env.APP_PUBLIC_URL} (${elapsedMs} ms)\n`)
        if (!isProduction(env)) {
          process.stdout.write(`API 文档 ${new URL('/doc', env.APP_PUBLIC_URL).href}\n`)
        }
        if (env.HATCHET_PROVIDER !== 'stub') {
          process.stdout.write(`Hatchet ${env.HATCHET_DASHBOARD_URL || '已启用'}\n`)
        }
      })
    }),
  )
}

export function runServer(startHttp: HttpStarter, options?: ServerBootstrapOptions): Promise<void> {
  const { layerOptions, parallelDevStartup = false, ...bootstrapOptions } = options ?? {}
  return bootstrap(buildServerLayer(startHttp, parallelDevStartup, layerOptions), bootstrapOptions)
}
