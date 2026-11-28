import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Resource } from '@effect/opentelemetry/Resource'
import { Layer } from 'effect'

import { HealthRegistry, WideEventSink, type HealthRegistryShape } from '@verluma/runtime'

import { findNoticeTargetUserIdsRepo } from '../features/system/notices/repo.ts'
import { AuditService } from '../infra/audit.layer.ts'
import { AuthService } from '../infra/auth.layer.ts'
import { AuthzService } from '../infra/authz.layer.ts'
import { CaptchaService } from '../infra/captcha.layer.ts'
import { DbService } from '../infra/db.layer.ts'
import { EnvService, type AppEnv } from '../infra/env.ts'
import { HatchetService } from '../infra/hatchet.layer.ts'
import { IdempotencyService } from '../infra/idempotency.layer.ts'
import { InboxService } from '../infra/inbox.layer.ts'
import { buildOtelLayer } from '../infra/otel.layer.ts'
import { RedisService } from '../infra/redis.layer.ts'
import { StorageService } from '../infra/storage.layer.ts'
import { WebhookService, createHmacWebhookAdapter } from '../infra/webhook.layer.ts'
import { SseHubService } from '../shared/sse-hub.ts'

export type CoreAppServices =
  | EnvService
  | HealthRegistry
  | DbService
  | RedisService
  | WideEventSink
  | HatchetService
  | WebhookService
  | AuthService
  | AuditService
  | IdempotencyService
  | AuthzService
  | CaptchaService
  | StorageService
  | InboxService
  | SseHubService
  | Resource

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
  if (env.WEBHOOK_HMAC_SECRET.length === 0) {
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

export interface CoreAppLayerOptions {
  /** 透传外层 `bootstrap` 创建的 `HealthRegistry`，使 DB 与 Redis 探针自动注册到 `/readyz` */
  readonly health?: HealthRegistryShape
}

/**
 * 组装 `server.ts`（`APP_ROLE=all|api`）与 `worker.ts`（`APP_ROLE=worker`）共用的核心基础设施 `CoreAppLayer`：
 * - 数据库、Redis、Hatchet、Webhook、鉴权、幂等、人机验证、对象存储与审计服务全量绑定到同一 Effect `Scope`；
 * - 优雅停机时按依赖拓扑自动逆序释放资源。
 */
export function buildCoreAppLayer(
  env: AppEnv,
  options?: CoreAppLayerOptions,
): Layer.Layer<CoreAppServices, Error> {
  const resolvedHealthLayer = options?.health
    ? Layer.succeed(HealthRegistry, options.health)
    : HealthRegistry.layer
  const envLayer = Layer.succeed(EnvService, EnvService.of(env))
  const dbLayer = DbService.layerPostgres(env.DATABASE_URL).pipe(Layer.provide(resolvedHealthLayer))
  const redisLayer = RedisService.layerLive(env.REDIS_URL).pipe(Layer.provide(resolvedHealthLayer))
  const wideEventSinkLayer = WideEventSink.layer({
    mode: env.NODE_ENV === 'production' ? 'production' : 'development',
    // 锚定到仓库根目录：无论从 `apps/api` 还是仓库根启动，`pnpm logs` 都读取同一份开发态宽事件。
    ndjsonPath:
      env.NODE_ENV === 'production'
        ? null
        : fileURLToPath(
            new URL(
              basename(import.meta.dirname) === 'dist'
                ? '../../../.logs/dev.ndjson'
                : '../../../../.logs/dev.ndjson',
              import.meta.url,
            ),
          ),
  })

  const hatchetLayer =
    env.HATCHET_PROVIDER === 'real'
      ? HatchetService.layerLive({ token: env.HATCHET_CLIENT_TOKEN })
      : HatchetService.layerStub()

  const captchaLayer =
    env.CAPTCHA_PROVIDER === 'cap'
      ? CaptchaService.layerCap().pipe(Layer.provide(redisLayer))
      : CaptchaService.layerStub()

  const storageLayer =
    env.NODE_ENV === 'test' ? StorageService.layerStub() : StorageService.layerS3(env)

  const authzLayer = AuthzService.layer.pipe(Layer.provide(redisLayer))
  const auditLayer = AuditService.layerLive.pipe(Layer.provide(dbLayer))
  const idempotencyLayer = IdempotencyService.layer.pipe(Layer.provide(dbLayer))

  // 模板仅内置渠道无关的 HMAC 示例：未配置密钥时不注册任何回调渠道，启用后强制开启时间戳防重放时间窗校验
  const webhookAdapters = createDefaultWebhookAdapters(env)

  const webhookLayer = WebhookService.layer({ adapters: webhookAdapters }).pipe(
    Layer.provide(Layer.mergeAll(dbLayer, hatchetLayer)),
  )

  const sseHubLayer = SseHubService.layer({
    subscribeBroadcast: env.APP_ROLE !== 'worker',
    filterNoticeRecipients: (audience, ids) =>
      findNoticeTargetUserIdsRepo(
        audience.targetScope,
        audience.targetDepartmentIds,
        audience.targetRoleIds,
        ids,
      ),
  }).pipe(Layer.provide(Layer.mergeAll(dbLayer, redisLayer)))

  const authLayer = AuthService.layerLive(env).pipe(
    Layer.provide(Layer.mergeAll(dbLayer, redisLayer, captchaLayer, authzLayer, sseHubLayer)),
  )

  const inboxLayer = InboxService.layerLive.pipe(
    Layer.provide(Layer.mergeAll(dbLayer, sseHubLayer)),
  )

  const otelLayer = buildOtelLayer(env)

  return Layer.mergeAll(
    envLayer,
    resolvedHealthLayer,
    dbLayer,
    redisLayer,
    wideEventSinkLayer,
    hatchetLayer,
    webhookLayer,
    authLayer,
    auditLayer,
    idempotencyLayer,
    authzLayer,
    captchaLayer,
    storageLayer,
    inboxLayer,
    sseHubLayer,
    otelLayer,
  )
}
