import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
} from '#core/primitives'
import { WebhookEventStatusSchema } from '#enums'

/** 运维台可见的受控 Redis 命名空间前缀白名单 */
export const OPS_CACHE_NAMESPACES = ['authz:', 'ratelimit:', 'captcha:', 'cache:'] as const
export const OpsCacheNamespaceSchema = z
  .enum(OPS_CACHE_NAMESPACES)
  .meta({ description: '受控 Redis 缓存命名空间前缀' })
export type OpsCacheNamespace = z.infer<typeof OpsCacheNamespaceSchema>

/** 允许执行按前缀清理的受控 Redis 白名单（严禁包含 authz:，权限缓存一律走全局版本号递增失效） */
export const OPS_PURGEABLE_PREFIXES = ['cache:', 'captcha:', 'ratelimit:'] as const
export const OpsPurgeablePrefixSchema = z
  .enum(OPS_PURGEABLE_PREFIXES)
  .meta({ description: '允许清理的受控 Redis 命名空间前缀白名单' })
export type OpsPurgeablePrefix = z.infer<typeof OpsPurgeablePrefixSchema>

export const OPS_HEALTH_STATUSES = ['ok', 'degraded', 'draining'] as const
export const OpsHealthStatusSchema = z
  .enum(OPS_HEALTH_STATUSES)
  .meta({ description: '运行态总体健康状态' })
export type OpsHealthStatus = z.infer<typeof OpsHealthStatusSchema>

export const OPS_PROBE_STATUSES = ['ok', 'fail', 'timeout'] as const
export const OpsProbeStatusSchema = z
  .enum(OPS_PROBE_STATUSES)
  .meta({ description: '单依赖健康探针状态' })
export type OpsProbeStatus = z.infer<typeof OpsProbeStatusSchema>

export const OPS_CACHE_MODES = ['redis', 'postgres', 'stub'] as const
export const OpsCacheModeSchema = z.enum(OPS_CACHE_MODES).meta({ description: '共享状态后端' })
export type OpsCacheMode = z.infer<typeof OpsCacheModeSchema>

export const OpsHealthProbeSchema = z.object({
  name: NonEmptyStringSchema.max(64).meta({ description: '探针名称（如 postgres / redis）' }),
  status: OpsProbeStatusSchema,
  latencyMs: z.number().min(0).meta({ description: '探针耗时（毫秒）' }),
  detail: z.string().max(256).nullable().meta({ description: '探针异常或超时说明' }),
})
export type OpsHealthProbe = z.infer<typeof OpsHealthProbeSchema>

export const OpsRuntimeStatusOutputSchema = z.object({
  status: OpsHealthStatusSchema,
  timestamp: IsoDateTimeSchema.meta({ description: '采集时间（UTC）' }),
  nodeVersion: NonEmptyStringSchema.max(32).meta({ description: 'Node.js 运行时版本' }),
  pid: z.int().min(1).meta({ description: '当前进程 PID' }),
  uptimeSeconds: z.number().min(0).meta({ description: '进程已运行时长（秒）' }),
  memory: z.object({
    rssBytes: z.int().min(0).meta({ description: '常驻集内存 RSS（字节）' }),
    heapUsedBytes: z.int().min(0).meta({ description: 'V8 已用堆内存（字节）' }),
    heapTotalBytes: z.int().min(0).meta({ description: 'V8 堆总容量（字节）' }),
    externalBytes: z.int().min(0).meta({ description: 'C++ 外部对象内存（字节）' }),
  }),
  cpu: z.object({
    userMicros: z.int().min(0).meta({ description: '累计用户态 CPU 时间（微秒）' }),
    systemMicros: z.int().min(0).meta({ description: '累计内核态 CPU 时间（微秒）' }),
    usagePercent: z.number().min(0).meta({ description: '近进程周期估算 CPU 占用率（%）' }),
  }),
  eventLoop: z.object({
    minMs: z.number().min(0).meta({ description: '事件循环最小延迟（毫秒）' }),
    meanMs: z.number().min(0).meta({ description: '事件循环平均延迟（毫秒）' }),
    p50Ms: z.number().min(0).meta({ description: '事件循环 P50 延迟（毫秒）' }),
    p99Ms: z.number().min(0).meta({ description: '事件循环 P99 延迟（毫秒）' }),
    maxMs: z.number().min(0).meta({ description: '事件循环最大延迟（毫秒）' }),
  }),
  sse: z.object({
    totalConnections: z.int().min(0).meta({ description: '当前进程活跃 SSE 连接数' }),
    onlineUsers: z.int().min(0).meta({ description: '当前进程在线 SSE 用户数' }),
    maxTotal: z.int().min(0).meta({ description: '进程最大 SSE 连接上限' }),
    maxPerUser: z.int().min(0).meta({ description: '单用户最大 SSE 连接上限' }),
  }),
  probes: z.array(OpsHealthProbeSchema).meta({ description: '已注册基础设施健康探针列表' }),
})
export type OpsRuntimeStatusOutput = z.infer<typeof OpsRuntimeStatusOutputSchema>

export const OpsCacheNamespaceInfoSchema = z.object({
  prefix: OpsCacheNamespaceSchema,
  label: NonEmptyStringSchema.max(64).meta({ description: '命名空间中文名称' }),
  description: NonEmptyStringSchema.max(256).meta({ description: '命名空间用途说明' }),
  purgeablePrefix: OpsPurgeablePrefixSchema.nullable().meta({
    description: '允许直接按前缀清理的目标前缀，null 表示禁止直接删除（如 authz: 需走版本失效）',
  }),
})
export type OpsCacheNamespaceInfo = z.infer<typeof OpsCacheNamespaceInfoSchema>

export const OpsCacheOverviewOutputSchema = z.object({
  mode: OpsCacheModeSchema,
  connected: z.boolean().meta({ description: '缓存连接是否可用' }),
  expiredCount: z
    .int()
    .nonnegative()
    .optional()
    .meta({ description: '已过期等待清理的状态条目数' }),
  redisVersion: z.string().max(64).nullable().meta({ description: 'Redis 服务端版本号' }),
  usedMemoryBytes: z.int().min(0).nullable().meta({ description: '已用内存（字节）' }),
  usedMemoryHuman: z.string().max(32).nullable().meta({ description: '已用内存可读字符串' }),
  totalKeys: z.int().min(0).meta({ description: '缓存条目数，Redis 返回当前逻辑库总数' }),
  keyspaceHits: z.int().min(0).nullable().meta({ description: '累计缓存命中次数' }),
  keyspaceMisses: z.int().min(0).nullable().meta({ description: '累计缓存未命中次数' }),
  hitRatePercent: z.number().min(0).max(100).nullable().meta({ description: '缓存命中率（%）' }),
  authzVersion: z.int().min(0).meta({ description: '当前全局权限缓存版本号（authz:ver）' }),
  namespaces: z.array(OpsCacheNamespaceInfoSchema).meta({ description: '受控命名空间清单' }),
})
export type OpsCacheOverviewOutput = z.infer<typeof OpsCacheOverviewOutputSchema>

export const ListOpsCacheKeysInputSchema = z.object({
  namespace: OpsCacheNamespaceSchema.default('authz:').meta({
    description: '按受控命名空间前缀扫描（严禁全库无前缀扫描）',
  }),
  keyword: z.string().trim().max(128).optional().meta({ description: '键名关键字过滤' }),
  cursor: z.string().trim().max(64).default('0').meta({ description: 'SCAN 分页游标（首页传 0）' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(30)
    .meta({ description: '单次扫描返回键上限（1~100）' }),
})
export type ListOpsCacheKeysInput = z.infer<typeof ListOpsCacheKeysInputSchema>

export const OpsCacheKeyItemSchema = z.object({
  key: NonEmptyStringSchema.max(512).meta({ description: 'Redis 键名' }),
  namespace: OpsCacheNamespaceSchema,
  type: NonEmptyStringSchema.max(32).meta({ description: 'Redis 数据类型（string / hash 等）' }),
  ttlSeconds: z.int().min(-2).meta({ description: '剩余过期秒数（-1 永不过期，-2 不存在）' }),
  sizeBytes: z.int().min(0).nullable().meta({ description: '占用内存或字节长度估算' }),
  preview: z.string().max(128).nullable().meta({
    description: '脱敏元数据摘要（绝不包含 Token/密钥/敏感原始值）',
  }),
})
export type OpsCacheKeyItem = z.infer<typeof OpsCacheKeyItemSchema>

export const ListOpsCacheKeysOutputSchema = z.object({
  items: z.array(OpsCacheKeyItemSchema),
  nextCursor: z
    .string()
    .max(64)
    .nullable()
    .meta({ description: '下一页 SCAN 游标（null 表示已结束）' }),
  hasMore: z.boolean().meta({ description: '是否还有后续键可扫描' }),
  scannedCount: z.int().min(0).meta({ description: '本次实际检查的键数量' }),
})
export type ListOpsCacheKeysOutput = z.infer<typeof ListOpsCacheKeysOutputSchema>

export const InvalidateAuthzCacheOutputSchema = z.object({
  previousVersion: z.int().min(0).meta({ description: '递增前的全局权限缓存版本' }),
  currentVersion: z.int().min(0).meta({ description: '递增后的全局权限缓存版本' }),
  invalidatedAt: IsoDateTimeSchema.meta({ description: '失效执行时间（UTC）' }),
})
export type InvalidateAuthzCacheOutput = z.infer<typeof InvalidateAuthzCacheOutputSchema>

/** 清理子前缀不允许通配符、空白与控制字符，防止通配符越界或键注入 */
const SAFE_CACHE_SEGMENT_RE = /^[A-Za-z0-9:._/-]+$/

export const PurgeCacheByPrefixInputSchema = z.object({
  prefix: OpsPurgeablePrefixSchema,
  subPrefix: z
    .string()
    .trim()
    .max(128)
    .regex(SAFE_CACHE_SEGMENT_RE, '子前缀仅允许字母、数字与 : . _ / - 字符，严禁通配符')
    .optional()
    .meta({ description: '可选子前缀后缀（拼接在白名单 prefix 之后，严禁含 * ? [ ]）' }),
  exactKey: z
    .string()
    .trim()
    .max(256)
    .regex(SAFE_CACHE_SEGMENT_RE, '单键名仅允许字母、数字与 : . _ / - 字符')
    .optional()
    .meta({ description: '可选精确单键清理（必须以所选白名单 prefix 开头）' }),
  maxKeys: z.int().min(1).max(5000).default(1000).meta({ description: '单次最大清理键数上限' }),
})
export type PurgeCacheByPrefixInput = z.infer<typeof PurgeCacheByPrefixInputSchema>

export const PurgeCacheByPrefixOutputSchema = z.object({
  targetPrefix: NonEmptyStringSchema.max(256).meta({ description: '实际执行的清理目标键或前缀' }),
  deletedCount: z.int().min(0).meta({ description: '实际删除的键数量' }),
  truncated: z.boolean().meta({ description: '是否因达到 maxKeys 上限而截断' }),
  purgedAt: IsoDateTimeSchema.meta({ description: '清理执行时间（UTC）' }),
})
export type PurgeCacheByPrefixOutput = z.infer<typeof PurgeCacheByPrefixOutputSchema>

export const WebhookEventSummarySchema = z.object({
  id: EntityIdSchema,
  provider: NonEmptyStringSchema.max(64).meta({
    description: '回调渠道标识（如 stripe / github）',
  }),
  merchantAccount: NonEmptyStringSchema.max(128).meta({ description: '商户或应用账号标识' }),
  eventId: NonEmptyStringSchema.max(256).meta({ description: '渠道侧幂等事件 ID' }),
  status: WebhookEventStatusSchema,
  attempts: z.int().min(0).meta({ description: '累计消费尝试次数' }),
  lastError: z.string().max(1000).nullable().meta({ description: '最近一次处理失败原因' }),
  receivedAt: IsoDateTimeSchema.meta({ description: '验签落库接收时间（UTC）' }),
  processedAt: IsoDateTimeSchema.nullable().meta({ description: '成功处理完成时间（UTC）' }),
})
export type WebhookEventSummary = z.infer<typeof WebhookEventSummarySchema>

export const WebhookEventDetailSchema = WebhookEventSummarySchema.extend({
  payload: z
    .record(z.string(), z.unknown())
    .meta({ description: '已验签落库的原始回调 JSON 载荷' }),
})
export type WebhookEventDetail = z.infer<typeof WebhookEventDetailSchema>

export const WEBHOOK_EVENT_SORT_BY = ['receivedAt', 'processedAt', 'attempts', 'status'] as const

export const ListWebhookEventsInputSchema = createOffsetQuerySchema(WEBHOOK_EVENT_SORT_BY, {
  sortBy: 'receivedAt',
  sortOrder: 'desc',
}).extend({
  provider: z.string().trim().max(64).optional().meta({ description: '按回调渠道筛选' }),
  status: WebhookEventStatusSchema.optional().meta({ description: '按事件处理状态筛选' }),
  merchantAccount: z.string().trim().max(128).optional().meta({ description: '按商户账号筛选' }),
})
export type ListWebhookEventsInput = z.infer<typeof ListWebhookEventsInputSchema>

export const ListWebhookEventsOutputSchema = createOffsetPageSchema(WebhookEventSummarySchema)
export type ListWebhookEventsOutput = z.infer<typeof ListWebhookEventsOutputSchema>

export const WebhookEventIdInputSchema = z.object({
  id: UuidSchema.meta({ description: 'Webhook 事件记录 ID' }),
})
export type WebhookEventIdInput = z.infer<typeof WebhookEventIdInputSchema>

export const ReplayWebhookEventOutputSchema = z.object({
  id: UuidSchema.meta({ description: 'Webhook 事件记录 ID' }),
  provider: NonEmptyStringSchema.max(64).meta({ description: '回调渠道标识' }),
  previousStatus: WebhookEventStatusSchema,
  status: WebhookEventStatusSchema,
  dispatched: z.boolean().meta({ description: '是否已成功派发或执行重放' }),
  outcome: z.enum(['queued', 'processed', 'skipped']).meta({ description: '重放派发结果' }),
  replayedAt: IsoDateTimeSchema.meta({ description: '手工重放触发时间（UTC）' }),
})
export type ReplayWebhookEventOutput = z.infer<typeof ReplayWebhookEventOutputSchema>

export const ReconcileWebhooksInputSchema = z.object({
  limit: z.int().min(1).max(200).default(50).meta({ description: '本次巡检捞取上限（1~200）' }),
  staleAfterSeconds: z
    .int()
    .min(0)
    .max(86_400)
    .default(30)
    .meta({ description: '滞留判定阈值（秒，默认 30 秒）' }),
  maxAttempts: z.int().min(1).max(20).default(5).meta({ description: '最大允许重试次数上限' }),
})
export type ReconcileWebhooksInput = z.infer<typeof ReconcileWebhooksInputSchema>

export const ReconcileWebhooksOutputSchema = z.object({
  requeued: z.int().min(0).meta({ description: '本次重新入队的滞留事件数量' }),
  eventIds: z.array(UuidSchema).meta({ description: '重新入队的事件 ID 列表' }),
  reconciledAt: IsoDateTimeSchema.meta({ description: '兜底巡检执行时间（UTC）' }),
})
export type ReconcileWebhooksOutput = z.infer<typeof ReconcileWebhooksOutputSchema>
