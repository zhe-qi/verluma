import { join } from 'node:path'

import type { Resource } from '@effect/opentelemetry/Resource'
import { type Context, Effect, Layer } from 'effect'

import { HealthRegistry, WideEventSink, type HealthRegistryShape } from '@verluma/runtime'

import { AuditService } from '../infra/audit.layer.ts'
import { AuthService } from '../infra/auth.layer.ts'
import { AuthzService } from '../infra/authz.layer.ts'
import { CaptchaService } from '../infra/captcha.layer.ts'
import { DbService } from '../infra/db.layer.ts'
import { emitDevSummary } from '../infra/dev-events.ts'
import { EnvService, isProduction, type AppEnv } from '../infra/env.ts'
import { HatchetService } from '../infra/hatchet.layer.ts'
import { IdempotencyService } from '../infra/idempotency.layer.ts'
import { InboxService } from '../infra/inbox.layer.ts'
import { LogArchiveService, type LogArchiveAdapter } from '../infra/log-archive.layer.ts'
import {
  createHttpLogDrainAdapter,
  createStdoutLogDrainAdapter,
  LogDrainService,
  type LogDrainAdapter,
} from '../infra/log-drain.layer.ts'
import { buildOtelLayer } from '../infra/otel.layer.ts'
import { postgresStateLayer } from '../infra/postgres-state.ts'
import { RedisService } from '../infra/redis.layer.ts'
import { SessionStoreService } from '../infra/session-store.ts'
import { StorageService } from '../infra/storage.layer.ts'
import {
  WebhookService,
  createHmacWebhookAdapter,
  type WebhookEventProcessor,
} from '../infra/webhook.layer.ts'
import { ModuleRegistry } from '../shared/module-manifest.ts'
import { SseHubService } from '../shared/sse-hub.ts'
import { findWorkspaceRoot } from '../shared/workspace-path.ts'
import { buildModuleLayers, moduleRegistry } from './modules.gen.ts'

export type CoreAppServices = Layer.Success<ReturnType<typeof buildCoreAppLayer>>

/** 默认 HMAC Webhook 适配器的防重放时间戳请求头名称与最大允许时钟偏差（300 秒） */
export const DEFAULT_WEBHOOK_TIMESTAMP_HEADER = 'x-webhook-timestamp'
export const DEFAULT_WEBHOOK_MAX_CLOCK_SKEW_SECONDS = 300

/**
 * 构造运行态默认 HMAC Webhook 渠道适配器列表：
 * - 未配置 `WEBHOOK_HMAC_SECRET` 时不注册任何回调渠道，避免默认暴露弱验签入口；
 * - 启用后强制开启 `timestampHeader` 签名绑定与 300 秒防重放时间窗校验。
 */
export function createDefaultWebhookAdapters(
  env: Pick<AppEnv, 'WEBHOOK_PROVIDER_NAME' | 'WEBHOOK_HMAC_SECRET'>,
) {
  if (env.WEBHOOK_HMAC_SECRET === '') {
    return []
  }
  return [
    createHmacWebhookAdapter({
      provider: env.WEBHOOK_PROVIDER_NAME,
      signingSecret: env.WEBHOOK_HMAC_SECRET,
      timestampHeader: DEFAULT_WEBHOOK_TIMESTAMP_HEADER,
      maxClockSkewSeconds: DEFAULT_WEBHOOK_MAX_CLOCK_SKEW_SECONDS,
    }),
  ]
}

export function buildWebhookLayer(
  env: Pick<AppEnv, 'WEBHOOK_PROVIDER_NAME' | 'WEBHOOK_HMAC_SECRET'>,
  processor?: WebhookEventProcessor,
) {
  const adapters = createDefaultWebhookAdapters(env)
  if (adapters.length > 0 && !processor) {
    throw new Error('启用 Webhook 前，请为 API 和 Worker 装配 webhookProcessor')
  }
  return WebhookService.layer({ adapters, ...(processor && { onProcess: processor }) })
}

export function createDefaultLogDrainAdapters(
  env: Pick<
    AppEnv,
    | 'LOG_DRAIN_MODE'
    | 'LOG_DRAIN_HTTP_URL'
    | 'LOG_DRAIN_HTTP_FORMAT'
    | 'LOG_DRAIN_HTTP_TOKEN'
    | 'LOG_DRAIN_TIMEOUT_MS'
  >,
): LogDrainAdapter[] {
  switch (env.LOG_DRAIN_MODE) {
    case 'disabled':
      return []
    case 'stdout':
      return [createStdoutLogDrainAdapter()]
    case 'http':
      return [
        createHttpLogDrainAdapter({
          url: env.LOG_DRAIN_HTTP_URL,
          format: env.LOG_DRAIN_HTTP_FORMAT,
          ...(env.LOG_DRAIN_HTTP_TOKEN ? { bearerToken: env.LOG_DRAIN_HTTP_TOKEN } : {}),
          timeoutMs: env.LOG_DRAIN_TIMEOUT_MS,
        }),
      ]
  }
}

export interface CoreAppLayerOptions {
  /** API 和 Worker 必须装配同一业务处理器，才可启用回调渠道。 */
  readonly webhookProcessor?: WebhookEventProcessor
  /** 透传外层 `bootstrap` 创建的 `HealthRegistry`，使 DB 与 Redis 探针自动注册到 `/readyz` */
  readonly health?: HealthRegistryShape
  /** 与环境变量配置的默认外发适配器一同投递。 */
  readonly logDrainAdapters?: readonly LogDrainAdapter[]
  /** 优先使用自定义归档适配器。 */
  readonly logArchiveAdapter?: LogArchiveAdapter
  /** 仅限本地开发或测试夹具显式注入的数据库替代 Layer（如 dev:lite 的 PGlite）；生产构建默认只装配真实 Postgres。 */
  readonly dbLayer?: Layer.Layer<DbService, Error, HealthRegistry>
  /** 仅限本地开发或测试夹具显式注入的 Redis 替代 Layer；生产构建默认只装配真实 Redis。 */
  readonly redisLayer?: Layer.Layer<RedisService, Error, HealthRegistry>
  /** 仅限本地开发或测试夹具显式注入的 OTel 替代 Layer；生产构建默认只装配真实 OTLP 导出器。 */
  readonly otelLayer?: Layer.Layer<Resource, Error>
  /** 仅限本地开发或测试夹具显式注入的 Hatchet 替代 Layer；生产构建默认只装配真实适配器。 */
  readonly hatchetLayer?: Layer.Layer<HatchetService, Error>
  /** 仅限本地开发或测试夹具显式注入的 Captcha 替代 Layer；生产构建默认只装配真实适配器。 */
  readonly captchaLayer?: Layer.Layer<CaptchaService, Error>
  /** 仅限本地开发或测试夹具显式注入的 Storage 替代 Layer；生产构建默认只装配真实 S3 适配器。 */
  readonly storageLayer?: Layer.Layer<StorageService, Error>
  /** 仅限本地开发或测试夹具注入的可选模块上下文引用（如 dev:lite 的进程内 AI 配额后端）。 */
  readonly extraContext?: Context.Context<never>
}

/**
 * 组装 `server.ts`（`APP_ROLE=all|api`）与 `worker.ts`（`APP_ROLE=worker`）共用的核心基础设施 `CoreAppLayer`：
 * - 数据库、Redis、Hatchet、Webhook、鉴权、幂等、人机验证、对象存储与审计服务全量绑定到同一 Effect `Scope`；
 * - 优雅停机时按依赖拓扑自动逆序释放资源。
 */
export function buildCoreAppLayer(env: AppEnv, options?: CoreAppLayerOptions) {
  const hasDevOverrides =
    options?.dbLayer !== undefined ||
    options?.redisLayer !== undefined ||
    options?.otelLayer !== undefined ||
    options?.hatchetLayer !== undefined ||
    options?.captchaLayer !== undefined ||
    options?.storageLayer !== undefined ||
    options?.extraContext !== undefined
  if (isProduction(env) && hasDevOverrides) {
    throw new Error('生产环境禁止注入开发或测试替代基础设施 Layer')
  }

  const resolvedHealthLayer = options?.health
    ? Layer.succeed(HealthRegistry, options.health)
    : HealthRegistry.layer
  const envLayer = Layer.succeed(EnvService, EnvService.of(env))
  const dbLayer = (
    options?.dbLayer ??
    DbService.layerPostgres(env.DATABASE_URL, { checkMigrations: isProduction(env) })
  ).pipe(Layer.provide(resolvedHealthLayer))
  const redisLayer = (
    options?.redisLayer ??
    (env.STATE_PROVIDER === 'postgres'
      ? postgresStateLayer(env.DATABASE_URL)
      : RedisService.layerLive(env.REDIS_URL))
  ).pipe(Layer.provide(resolvedHealthLayer))
  const wideEventSinkLayer = WideEventSink.layer({
    mode: isProduction(env) ? 'production' : 'development',
    sendSummary: emitDevSummary,
    ndjsonPath: isProduction(env) ? null : join(findWorkspaceRoot() ?? '.', '.logs/dev.ndjson'),
  })

  const hatchetLayer: Layer.Layer<HatchetService, Error> =
    options?.hatchetLayer ??
    (env.HATCHET_PROVIDER === 'real'
      ? HatchetService.layerLive({ token: env.HATCHET_CLIENT_TOKEN })
      : Layer.effect(
          HatchetService,
          Effect.fail(
            new Error(
              'buildCoreAppLayer 仅装配真实 Hatchet 适配器；请配置 HATCHET_PROVIDER=real，或在开发/测试入口显式注入 hatchetLayer',
            ),
          ),
        ))

  const captchaLayer: Layer.Layer<CaptchaService, Error> =
    options?.captchaLayer ??
    (env.CAPTCHA_PROVIDER === 'cap'
      ? CaptchaService.layerCap().pipe(Layer.provide(redisLayer))
      : Layer.effect(
          CaptchaService,
          Effect.fail(
            new Error(
              'buildCoreAppLayer 仅装配真实 Captcha 适配器；请配置 CAPTCHA_PROVIDER=cap，或在开发/测试入口显式注入 captchaLayer',
            ),
          ),
        ))

  const storageLayer: Layer.Layer<StorageService, Error> =
    options?.storageLayer ?? StorageService.layerS3(env)
  const logDrainLayer = LogDrainService.layerLive({
    adapters: [...createDefaultLogDrainAdapters(env), ...(options?.logDrainAdapters ?? [])],
    source: { service: env.OTEL_SERVICE_NAME, environment: env.NODE_ENV },
  })
  const logArchiveLayer = options?.logArchiveAdapter
    ? LogArchiveService.layerAdapter(options.logArchiveAdapter)
    : env.LOG_ARCHIVE_ENABLED
      ? LogArchiveService.layerS3.pipe(Layer.provide(storageLayer))
      : LogArchiveService.layerDisabled

  const authzLayer = AuthzService.layer.pipe(Layer.provide(redisLayer))
  const auditLayer = AuditService.layerLive.pipe(Layer.provide([dbLayer, logDrainLayer]))
  const idempotencyLayer = IdempotencyService.layer.pipe(Layer.provide(dbLayer))

  const webhookLayer = buildWebhookLayer(env, options?.webhookProcessor).pipe(
    Layer.provide(Layer.mergeAll(dbLayer, hatchetLayer)),
  )

  const sseHubLayer = SseHubService.layer({
    subscribeBroadcast: env.APP_ROLE !== 'worker',
    filterNoticeRecipients: moduleRegistry.sseNoticeAudience,
  }).pipe(Layer.provide(Layer.mergeAll(dbLayer, redisLayer)))

  const sessionStoreLayer = SessionStoreService.layerLive.pipe(Layer.provide(dbLayer))

  const authLayer = AuthService.layerLive(env, moduleRegistry.auth?.(env)).pipe(
    Layer.provide(
      Layer.mergeAll(
        dbLayer,
        redisLayer,
        sessionStoreLayer,
        captchaLayer,
        authzLayer,
        sseHubLayer,
        logDrainLayer,
      ),
    ),
  )

  const inboxLayer = InboxService.layerLive.pipe(
    Layer.provide(Layer.mergeAll(dbLayer, sseHubLayer)),
  )

  const otelLayer = options?.otelLayer ?? buildOtelLayer(env)

  const core = Layer.mergeAll(
    envLayer,
    Layer.succeed(ModuleRegistry, moduleRegistry),
    resolvedHealthLayer,
    dbLayer,
    redisLayer,
    sessionStoreLayer,
    wideEventSinkLayer,
    hatchetLayer,
    webhookLayer,
    authLayer,
    auditLayer,
    logDrainLayer,
    logArchiveLayer,
    idempotencyLayer,
    authzLayer,
    captchaLayer,
    storageLayer,
    inboxLayer,
    sseHubLayer,
    otelLayer,
  )
  const resolvedCore = options?.extraContext
    ? Layer.merge(core, Layer.succeedContext(options.extraContext))
    : core
  return buildModuleLayers(env).pipe(Layer.provideMerge(resolvedCore))
}
