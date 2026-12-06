import { monitorEventLoopDelay } from 'node:perf_hooks'

import { Clock, Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { RedisService } from '#infra/redis.layer'
import { cleanupExpiredWebhookEvents, WebhookService } from '#infra/webhook.layer'
import { currentInstant } from '#shared/current-instant'
import { appError, type AppError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import {
  buildOffsetPage,
  OPS_CACHE_NAMESPACES,
  type ListOpsCacheKeysInput,
  type ListWebhookEventsInput,
  type OpsRuntimeStatusOutput,
  type PurgeCacheByPrefixInput,
  type ReconcileWebhooksInput,
} from '@verluma/contract'
import { HealthRegistry } from '@verluma/runtime'

import {
  OPS_CACHE_NAMESPACE_CATALOG,
  buildCacheKeySafePreview,
  computeCpuUsagePercent,
  computeHitRatePercent,
  nsToRoundedMs,
  resolvePurgeTarget,
  toWebhookEventDetail,
  toWebhookEventSummary,
} from './logic.ts'
import {
  deleteExpiredJobsBatchRepo,
  deleteExpiredRowsBatchRepo,
  findWebhookEventByIdRepo,
  listWebhookEventsRepo,
} from './repo.ts'

const CLEANUP_BATCH_LIMIT = 500
const CLEANUP_MAX_BATCHES = 20
const JOB_AND_NOTIFICATION_RETENTION_HOURS = 90 * 24

const drainExpired = Effect.fnUntraced(function* <R>(
  deleteBatch: (limit: number) => Effect.Effect<number, AppError, R>,
) {
  let total = 0
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
    const deleted = yield* deleteBatch(CLEANUP_BATCH_LIMIT)
    total += deleted
    if (deleted < CLEANUP_BATCH_LIMIT) {
      break
    }
  }
  return total
})

/** 分批释放过期记录和任务产物，每个批次独立提交。 */
export const cleanupExpiredOpsRecords = Effect.fn('ops.cleanupExpiredRecords')(function* () {
  const now = yield* currentInstant
  const cutoff = now.subtract({ hours: JOB_AND_NOTIFICATION_RETENTION_HOURS })
  return {
    idempotencyKeys: yield* drainExpired((limit) =>
      deleteExpiredRowsBatchRepo('idempotencyKeys', now, limit),
    ),
    sessions: yield* drainExpired((limit) => deleteExpiredRowsBatchRepo('sessions', now, limit)),
    verifications: yield* drainExpired((limit) =>
      deleteExpiredRowsBatchRepo('verifications', now, limit),
    ),
    webhookEvents: yield* drainExpired((limit) => cleanupExpiredWebhookEvents(now, limit)),
    notifications: yield* drainExpired((limit) =>
      deleteExpiredRowsBatchRepo('notifications', cutoff, limit),
    ),
    exportJobs: yield* drainExpired((limit) =>
      deleteExpiredJobsBatchRepo('exports', cutoff, now, limit),
    ),
    importJobs: yield* drainExpired((limit) =>
      deleteExpiredJobsBatchRepo('imports', cutoff, now, limit),
    ),
  }
})

/**
 * Event Loop 延迟直方图全局单例：模块导入时不产生副作用，
 * 首次采集运行态时惰性创建并 `enable()`，避免每请求重复注册性能钩子。
 */
let eventLoopHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null

function readEventLoopLatency(): OpsRuntimeStatusOutput['eventLoop'] {
  if (eventLoopHistogram === null) {
    eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 })
    eventLoopHistogram.enable()
  }
  const histogram = eventLoopHistogram
  return {
    minMs: nsToRoundedMs(histogram.min),
    meanMs: nsToRoundedMs(histogram.mean),
    p50Ms: nsToRoundedMs(histogram.percentile(50)),
    p99Ms: nsToRoundedMs(histogram.percentile(99)),
    maxMs: nsToRoundedMs(histogram.max),
  }
}

function toNonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

/** 采集进程运行态：健康探针、内存、CPU、Event Loop 延迟与 SSE 在线统计。 */
export const getRuntimeStatus = Effect.fn('ops.runtimeStatus')(function* () {
  const nowMs = yield* Clock.currentTimeMillis
  const maybeHealth = yield* Effect.serviceOption(HealthRegistry)
  const maybeHub = yield* Effect.serviceOption(SseHubService)

  const readiness = Option.isSome(maybeHealth)
    ? yield* maybeHealth.value.readiness()
    : { status: 'ok' as const, checks: {} }
  const probes = Object.entries(readiness.checks).map(([name, item]) => ({
    name,
    status: item.status,
    latencyMs: item.latencyMs,
    detail: item.detail ?? null,
  }))
  const sse = Option.isSome(maybeHub)
    ? maybeHub.value.getStats()
    : { totalConnections: 0, onlineUsers: 0, maxTotal: 0, maxPerUser: 0 }

  const uptimeSeconds = Math.max(0, process.uptime())
  const memory = process.memoryUsage()
  const cpu = process.cpuUsage()

  return {
    status: readiness.status,
    timestamp: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
    nodeVersion: process.version,
    pid: process.pid,
    uptimeSeconds,
    memory: {
      rssBytes: toNonNegativeInt(memory.rss),
      heapUsedBytes: toNonNegativeInt(memory.heapUsed),
      heapTotalBytes: toNonNegativeInt(memory.heapTotal),
      externalBytes: toNonNegativeInt(memory.external),
    },
    cpu: {
      userMicros: toNonNegativeInt(cpu.user),
      systemMicros: toNonNegativeInt(cpu.system),
      usagePercent: computeCpuUsagePercent(cpu.user, cpu.system, uptimeSeconds),
    },
    eventLoop: readEventLoopLatency(),
    sse,
    probes,
  } satisfies OpsRuntimeStatusOutput
})

/** 读取 Redis 缓存概览（运行模式、版本、内存、键总数、命中率与全局权限版本）。 */
export const getCacheOverview = Effect.fn('ops.cacheOverview')(function* () {
  const redis = yield* RedisService
  const overview = yield* redis.infoOverview()
  const authzVersion = yield* redis.getAuthzVersion()

  return {
    mode: overview.mode,
    connected: overview.connected,
    redisVersion: overview.redisVersion,
    usedMemoryBytes: overview.usedMemoryBytes,
    usedMemoryHuman: overview.usedMemoryHuman,
    totalKeys: overview.totalKeys,
    keyspaceHits: overview.keyspaceHits,
    keyspaceMisses: overview.keyspaceMisses,
    hitRatePercent: computeHitRatePercent(overview.keyspaceHits, overview.keyspaceMisses),
    authzVersion,
    namespaces: OPS_CACHE_NAMESPACES.map((prefix) => {
      const entry = OPS_CACHE_NAMESPACE_CATALOG[prefix]
      return {
        prefix,
        label: entry.label,
        description: entry.description,
        purgeablePrefix: entry.purgeablePrefix,
      }
    }),
  }
})

/** 按受控命名空间 SCAN 分页浏览缓存键元数据，仅返回脱敏语义预览，绝不回显原始值。 */
export const listCacheKeys = Effect.fn('ops.listCacheKeys')(function* (
  input: ListOpsCacheKeysInput,
) {
  const redis = yield* RedisService
  // 验证码键名含挑战或令牌标识，关键词匹配也会泄露原键信息。
  const redactKey = input.namespace === 'captcha:'
  const result = yield* redis.scanKeys({
    prefix: input.namespace,
    cursor: input.cursor,
    limit: input.limit,
    ...(!redactKey && input.keyword !== undefined && input.keyword.length > 0
      ? { keyword: input.keyword }
      : {}),
  })

  return {
    items: result.items.map((item, index) => ({
      key: redactKey ? `captcha:[REDACTED:${index + 1}]` : item.key,
      namespace: input.namespace,
      type: item.type.length > 0 ? item.type : 'unknown',
      ttlSeconds: Math.trunc(item.ttlSeconds),
      sizeBytes: item.sizeBytes === null ? null : toNonNegativeInt(item.sizeBytes),
      preview: buildCacheKeySafePreview(input.namespace, item.key),
    })),
    nextCursor: result.nextCursor,
    hasMore: result.hasMore,
    scannedCount: result.scannedCount,
  }
})

/** 递增全局权限缓存版本号，一键刷新全站权限缓存并记录审计日志。 */
export const invalidateAuthzCache = Effect.fn('ops.invalidateAuthzCache')(function* () {
  yield* CurrentActor
  const redis = yield* RedisService
  const audit = yield* AuditService
  const nowMs = yield* Clock.currentTimeMillis

  const newVersion = yield* redis.bumpAuthzVersion()
  const previousVersion = newVersion - 1

  yield* audit.record('ops_cache', {
    action: 'ops:cache_invalidate',
    afterSnapshot: { previousVersion, newVersion },
  })

  return {
    previousVersion,
    currentVersion: newVersion,
    invalidatedAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
  }
})

/** 在受控白名单命名空间内按单键或前缀分批清理缓存，并记录审计日志。 */
export const purgeCacheByPrefix = Effect.fn('ops.purgeCacheByPrefix')(function* (
  input: PurgeCacheByPrefixInput,
) {
  yield* CurrentActor
  const redis = yield* RedisService
  const audit = yield* AuditService
  const nowMs = yield* Clock.currentTimeMillis

  const result = yield* match(resolvePurgeTarget(input))
    .with({ kind: 'invalid_target' }, ({ reason }) => appError('UNPROCESSABLE_ENTITY', { reason }))
    .with({ kind: 'exact_key' }, ({ key }) =>
      Effect.gen(function* () {
        const deleted = yield* redis.del(key)
        return {
          targetPrefix: key,
          deletedCount: deleted > 0 ? 1 : 0,
          truncated: false,
        }
      }),
    )
    .with({ kind: 'prefix' }, ({ prefix }) =>
      Effect.gen(function* () {
        const purged = yield* redis.unlinkByPrefix(prefix, input.maxKeys)
        return {
          targetPrefix: prefix,
          deletedCount: purged.deletedCount,
          truncated: purged.truncated,
        }
      }),
    )
    .exhaustive()

  yield* audit.record('ops_cache', {
    action: 'ops:cache_purge',
    afterSnapshot: {
      targetPrefix: result.targetPrefix,
      deletedCount: result.deletedCount,
      truncated: result.truncated,
    },
  })

  return {
    ...result,
    purgedAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
  }
})

/** 分页筛选查询 Webhook 回调事件列表。 */
export const listWebhookEvents = Effect.fn('ops.listWebhookEvents')(function* (
  input: ListWebhookEventsInput,
) {
  const { rows, total } = yield* listWebhookEventsRepo(input)
  return buildOffsetPage({
    items: rows.map(toWebhookEventSummary),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

/** 查看单条 Webhook 事件完整载荷与错误详情。 */
export const getWebhookEventById = Effect.fn('ops.getWebhookEventById')(function* (id: string) {
  const row = yield* findWebhookEventByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: 'Webhook 事件' })
  }
  return toWebhookEventDetail(row)
})

/** 对失败或滞留的 Webhook 事件执行手工重放，异步派发后立即返回排队结果。 */
export const replayWebhookEvent = Effect.fn('ops.replayWebhookEvent')(function* (id: string) {
  yield* CurrentActor
  const webhook = yield* WebhookService
  const audit = yield* AuditService
  const row = yield* webhook.replayEvent(id)

  yield* audit.record('webhook_event', {
    action: 'ops:webhook_replay',
    resourceId: row.id,
    afterSnapshot: {
      provider: row.provider,
      eventId: row.eventId,
      previousStatus: row.previousStatus,
    },
  })

  return {
    id: row.id,
    provider: row.provider,
    previousStatus: row.previousStatus,
    status: row.status,
    dispatched: true,
    outcome: 'queued' as const,
    replayedAt: row.replayedAt,
  }
})

/** 手工触发 Webhook 滞留与可重试失败事件兜底补漏巡检。 */
export const reconcileWebhooks = Effect.fn('ops.reconcileWebhooks')(function* (
  input: ReconcileWebhooksInput,
) {
  yield* CurrentActor
  const maybeWebhook = yield* Effect.serviceOption(WebhookService)
  if (Option.isNone(maybeWebhook)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'Webhook 服务未装配，无法执行兜底补漏巡检',
      fix: '请确认 CoreAppLayer 已完成 WebhookService 装配',
    })
  }

  const audit = yield* AuditService
  const nowMs = yield* Clock.currentTimeMillis
  const result = yield* maybeWebhook.value.reconcileStaleEvents({
    limit: input.limit,
    staleAfterMs: input.staleAfterSeconds * 1_000,
    maxAttempts: input.maxAttempts,
  })

  yield* audit.record('webhook_event', {
    action: 'ops:webhook_reconcile',
    afterSnapshot: {
      requeued: result.requeued,
      eventIds: [...result.eventIds],
    },
  })

  return {
    requeued: result.requeued,
    eventIds: [...result.eventIds],
    reconciledAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
  }
})
