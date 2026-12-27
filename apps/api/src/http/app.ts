import fastifyCors from '@fastify/cors'
import fastifyHelmet from '@fastify/helmet'
import fastifyRateLimit from '@fastify/rate-limit'
import { type AnyRouter } from '@orpc/server'
import Fastify, { LogController, type FastifyInstance, type FastifyPluginAsync } from 'fastify'
import { type Redis } from 'ioredis'

import { type AuthServiceShape } from '#infra/auth.layer'
import { isProduction, type AppEnv } from '#infra/env'
import { type ContractScope } from '@verluma/contract'
import {
  type EffectRuntimeLike,
  type HealthRegistryShape,
  type ShutdownControllerShape,
  type WideEventSinkShape,
} from '@verluma/runtime'

import { moduleRegistry } from '../composition/modules.gen.ts'
import type { PostgresState } from '../infra/postgres-state.ts'
import { registerDevDetail } from './dev-detail.ts'
import { registerErrorHandlers } from './errors.ts'
import { authPlugin } from './plugins/auth.plugin.ts'
import { docsPlugin } from './plugins/docs.plugin.ts'
import { healthPlugin } from './plugins/health.plugin.ts'
import { openApiPlugin } from './plugins/openapi.plugin.ts'
import { rpcPlugin } from './plugins/rpc.plugin.ts'
import { ssePlugin } from './plugins/sse.plugin.ts'
import { webhookPlugin, type WebhookProviderHandler } from './plugins/webhook.plugin.ts'
import { stateRateStore } from './state-rate-limit.ts'
import { normalizeOrigin } from './utils.ts'
import { createWideEventHooks } from './wide-event.ts'

export type { WebhookProviderHandler } from './plugins/webhook.plugin.ts'

const DEFAULT_MAX_BODY_SIZE = 1024 * 1024

export interface CreateHttpAppOptions {
  readonly env: AppEnv
  readonly health: HealthRegistryShape
  readonly wideEventSink: WideEventSinkShape
  readonly auth: AuthServiceShape
  readonly effectRuntime: EffectRuntimeLike
  readonly routers: Record<ContractScope, AnyRouter>
  readonly shutdown?: ShutdownControllerShape
  /** 线上由所选状态后端驱动分布式限流，测试态可留空。 */
  readonly rateLimitRedis?: Redis
  readonly rateLimitPostgres?: PostgresState['rateLimit']
  readonly maxBodySize?: number
  readonly onWebhook?: WebhookProviderHandler
}

export type ModuleHttpPlugin = FastifyPluginAsync<
  Pick<CreateHttpAppOptions, 'env' | 'effectRuntime' | 'routers' | 'auth'> & {
    readonly baseContext: Awaited<ReturnType<EffectRuntimeLike['context']>>
    readonly getWideEvent: ReturnType<typeof createWideEventHooks>['get']
    readonly shutdownSignal?: AbortSignal
    readonly publicUrl: string
    readonly maxBodySize: number
  }
>

/**
 * 构建 Fastify 5 HTTP 入口壳：全局中间件与每请求宽事件在此装配，具体路由按职责拆成独立插件：
 * - `health`  `auth`  `rpc`  `openapi`  `docs`  `mcp`  `a2a`  `sse`  `webhook`（一插件一职责，各自封装 content-type parser）；
 * - `disableRequestLogging: true` 关闭默认 Pino 请求日志，统一走 Effect Wide Events 单一出口；
 * - `trustProxy` 直接透传已校验的 `env.APP_TRUST_PROXY`（`false` 或可信反代 IP/CIDR/loopback）；
 * - 未命中路由与框架层异常统一由 `setNotFoundHandler` / `setErrorHandler` 收敛为 `ERROR_CATALOG` 信封。
 */
export async function createHttpApp(options: CreateHttpAppOptions): Promise<FastifyInstance> {
  const maxBodySize = options.maxBodySize ?? DEFAULT_MAX_BODY_SIZE
  const app = Fastify({
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: options.env.APP_TRUST_PROXY,
    bodyLimit: maxBodySize,
    requestTimeout: 30_000,
    // SSE 每 15 秒发送心跳，连接空闲超时需覆盖心跳间隔。
    connectionTimeout: 60_000,
  })

  await app.register(fastifyHelmet, {
    // 非生产环境 Scalar /doc 需要加载 CDN 脚本与内联样式
    contentSecurityPolicy: isProduction(options.env),
  })

  // 启动时一次性解析基础 Effect Context，供宽事件与所有插件同步复用（消除每请求重复 await runtime.context()）
  const baseContext = await options.effectRuntime.context()

  // CORS 可在 onRequest 提前结束预检，先注入 X-Trace-Id 并初始化每请求宽事件。
  const wideEvents = createWideEventHooks(
    options.wideEventSink,
    options.effectRuntime,
    baseContext,
    options.env.APP_TRUST_TRACEPARENT,
  )
  app.addHook('onRequest', wideEvents.onRequest)
  app.addHook('onResponse', wideEvents.onResponse)
  app.addHook('onTimeout', wideEvents.onTimeout)

  await app.register(fastifyCors, {
    // 浏览器 `Origin` 头从不携带结尾斜杠，白名单必须先归一化，否则配置带 `/` 时 CORS 全量失败。
    origin: [
      normalizeOrigin(options.env.ADMIN_ORIGIN),
      normalizeOrigin(options.env.APP_PUBLIC_URL),
    ],
    credentials: true,
    exposedHeaders: [
      'Content-Disposition',
      'Standard-Server',
      'X-Trace-Id',
      'X-Ai-Conversation-Id',
    ],
  })

  await app.register(fastifyRateLimit, {
    // 与认证层共用完整的客户端地址，避免把同一 IPv6 子网中的不同主机合并。
    ipv6Subnet: 128,
    max: 300,
    timeWindow: '1 minute',
    // 限流存储瞬断时 fail-open，避免限流存储故障把正常业务请求打成 500
    skipOnError: true,
    ...(options.rateLimitPostgres ? { store: stateRateStore(options.rateLimitPostgres) } : {}),
    ...(options.rateLimitRedis !== undefined ? { redis: options.rateLimitRedis } : {}),
  })

  if (options.env.NODE_ENV === 'development') {
    registerDevDetail(app, wideEvents.get)
  }

  // 兜底错误处理必须在注册子作用域之前设置，子作用域才可继承
  registerErrorHandlers(app, { getWideEvent: wideEvents.get })

  const shared = {
    env: options.env,
    publicUrl: options.env.APP_PUBLIC_URL,
    auth: options.auth,
    effectRuntime: options.effectRuntime,
    baseContext,
    routers: options.routers,
    getWideEvent: wideEvents.get,
    shutdownSignal: options.shutdown?.signal,
    maxBodySize,
  }

  await app.register(healthPlugin, {
    health: options.health,
    baseContext,
    getWideEvent: wideEvents.get,
  })
  await app.register(authPlugin, {
    auth: options.auth,
    publicUrl: options.env.APP_PUBLIC_URL,
    effectRuntime: options.effectRuntime,
    baseContext,
    getWideEvent: wideEvents.get,
  })
  await app.register(webhookPlugin, {
    onWebhook: options.onWebhook,
    getWideEvent: wideEvents.get,
  })
  for (const plugin of moduleRegistry.httpPlugins) {
    app.register(plugin, shared)
  }
  await app.register(rpcPlugin, shared)
  await app.register(openApiPlugin, shared)
  await app.register(ssePlugin, {
    auth: options.auth,
    effectRuntime: options.effectRuntime,
    baseContext,
    getWideEvent: wideEvents.get,
    trustedOrigins: [options.env.ADMIN_ORIGIN, options.env.APP_PUBLIC_URL],
    ...(options.shutdown !== undefined ? { shutdown: options.shutdown } : {}),
  })

  if (!isProduction(options.env)) {
    await app.register(docsPlugin, shared)
  }

  return app
}
