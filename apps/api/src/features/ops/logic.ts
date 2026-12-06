import { match } from 'ts-pattern'

import { createRowMapper, type WithInstant } from '#shared/row-types'
import {
  OPS_CACHE_NAMESPACES,
  OPS_PURGEABLE_PREFIXES,
  WebhookEventDetailSchema,
  WebhookEventSummarySchema,
  type OpsCacheNamespace,
  type OpsPurgeablePrefix,
  type PurgeCacheByPrefixInput,
  type WebhookEventDetail,
  type WebhookEventStatus,
  type WebhookEventSummary,
} from '@verluma/contract'

/**
 * 受控缓存命名空间目录：与契约 `OPS_CACHE_NAMESPACES` 一一对应，
 * 仅向后端运维台暴露中文名称、用途说明与是否允许手工清理，不接触任何 Redis 原始值。
 */
export interface OpsCacheNamespaceCatalogEntry {
  readonly label: string
  readonly description: string
  readonly purgeable: boolean
  readonly purgeablePrefix: OpsPurgeablePrefix | null
}

export const OPS_CACHE_NAMESPACE_CATALOG: Readonly<
  Record<OpsCacheNamespace, OpsCacheNamespaceCatalogEntry>
> = {
  'authz:': {
    label: '权限主体缓存',
    description: 'Cedar 权限主体快照，按全局与单用户版本号分片存储，仅支持全局版本失效。',
    purgeable: false,
    purgeablePrefix: null,
  },
  'ratelimit:': {
    label: '限流滑动窗口',
    description: '分布式限流器滑动窗口计数与限流状态，可安全按前缀或单键清理。',
    purgeable: true,
    purgeablePrefix: 'ratelimit:',
  },
  'captcha:': {
    label: '人机验证挑战',
    description: '一次性人机验证 challenge 与票据状态，可安全按前缀或单键清理。',
    purgeable: true,
    purgeablePrefix: 'captcha:',
  },
  'cache:': {
    label: '业务只读缓存',
    description: '只读查询结果与空值穿透占位缓存，可安全按前缀或单键清理。',
    purgeable: true,
    purgeablePrefix: 'cache:',
  },
}

/** 严禁出现在清理目标中的通配符、空白与控制字符（防止 glob 越界或键注入） */
function containsUnsafePurgeSegment(value: string): boolean {
  for (const char of value) {
    if (char === '*' || char === '?' || char === '[' || char === ']') {
      return true
    }
    const codePoint = char.codePointAt(0) ?? 0
    // C0/C1 控制字符与 DEL 会破坏 Redis 键或日志可读性
    if (codePoint < 0x20 || codePoint === 0x7f) {
      return true
    }
    if (/\s/.test(char)) {
      return true
    }
  }
  return false
}

/** 权限缓存命名空间整体禁止按前缀清理，避免误删版本基准或单用户版本号 */
const AUTHZ_NAMESPACE_PREFIXES = ['authz:'] as const

function isPurgeablePrefix(value: string): value is OpsPurgeablePrefix {
  return OPS_PURGEABLE_PREFIXES.some((candidate) => candidate === value)
}

function invalidPurgeTarget(reason: string) {
  return { kind: 'invalid_target' as const, reason }
}

/**
 * 清理目标判定结果：
 * - `exact_key`：清理单个受控键；
 * - `prefix`：在受控白名单内按前缀分批清理（`prefix` 已包含可选子前缀）；
 * - `invalid_target`：目标越界或含危险字符，交由壳层映射 422。
 */
export type PurgeTargetDecision =
  | { readonly kind: 'exact_key'; readonly key: string }
  | { readonly kind: 'prefix'; readonly prefix: string }
  | { readonly kind: 'invalid_target'; readonly reason: string }

/**
 * 纯函数核心（安全核心）：校验运维台缓存清理目标。
 *
 * - 仅允许 `OPS_PURGEABLE_PREFIXES` 中的受控前缀，且一律拒绝 `authz:` 权限缓存命名空间；
 * - 精确单键必须落在所选前缀之下，且严禁通配符、空白、控制字符或权限缓存命名空间；
 * - 可选子前缀同样受危险字符约束，最终拼接为实际执行前缀。
 */
export function resolvePurgeTarget(input: PurgeCacheByPrefixInput): PurgeTargetDecision {
  const { prefix } = input
  if (!isPurgeablePrefix(prefix)) {
    return invalidPurgeTarget('所选的 Redis 命名空间不在受控清理白名单内')
  }
  if (AUTHZ_NAMESPACE_PREFIXES.some((candidate) => prefix.startsWith(candidate))) {
    return invalidPurgeTarget('权限缓存禁止通过运维台按前缀清理，请使用全局权限版本失效')
  }

  const exactKey = input.exactKey?.trim() ?? ''
  if (exactKey.length > 0) {
    if (exactKey === prefix) {
      return invalidPurgeTarget('单键名不能与清理前缀完全相同')
    }
    if (!exactKey.startsWith(prefix)) {
      return invalidPurgeTarget(`单键名必须以所选前缀 ${prefix} 开头`)
    }
    if (exactKey.includes('authz:')) {
      return invalidPurgeTarget('单键名不得涉及权限缓存命名空间')
    }
    if (containsUnsafePurgeSegment(exactKey)) {
      return invalidPurgeTarget('单键名严禁包含通配符、空白或控制字符')
    }
    return { kind: 'exact_key', key: exactKey }
  }

  const subPrefix = input.subPrefix?.trim() ?? ''
  if (subPrefix.length > 0) {
    if (subPrefix.includes('authz:')) {
      return invalidPurgeTarget('子前缀不得涉及权限缓存命名空间')
    }
    if (containsUnsafePurgeSegment(subPrefix)) {
      return invalidPurgeTarget('子前缀严禁包含通配符、空白或控制字符')
    }
    return { kind: 'prefix', prefix: `${prefix}${subPrefix}` }
  }

  return { kind: 'prefix', prefix }
}

/** 纯函数核心：缓存命中率（`hits + misses <= 0` 或无统计数据时返回 `null`） */
export function computeHitRatePercent(hits: number | null, misses: number | null): number | null {
  if (hits === null || misses === null) {
    return null
  }
  const total = hits + misses
  if (!Number.isFinite(total) || total <= 0) {
    return null
  }
  const rawPercent = (hits / total) * 100
  return Math.min(100, Math.max(0, Math.round(rawPercent * 10) / 10))
}

/**
 * 纯函数核心：缓存键脱敏语义预览。
 *
 * 为防泄露 Token / 密钥，本函数绝不读取或回显键对应的原始值，
 * 仅按受控命名空间返回固定中文语义说明；未知命名空间返回 `null`。
 */
export function buildCacheKeySafePreview(
  namespace: OpsCacheNamespace,
  _key: string,
): string | null {
  if (!OPS_CACHE_NAMESPACES.includes(namespace)) {
    return null
  }
  return match(namespace)
    .with('authz:', () => '权限主体快照（已脱敏）')
    .with('ratelimit:', () => '限流滑动窗口计数')
    .with('captcha:', () => '验证码挑战态（已脱敏）')
    .with('cache:', () => '业务只读缓存项')
    .exhaustive()
}

/** Webhook 手工重放允许的源状态（仅失败或滞留未处理可重放） */
export const WEBHOOK_REPLAY_ALLOWED_STATUSES = ['failed', 'received'] as const

/** Webhook 重放判定结果：`allow` 放行派发，`conflict` 携带现状交由壳层映射 409。 */
export type WebhookReplayDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'conflict'; readonly currentStatus: 'processed' | 'processing' }

/** 纯函数核心：按状态机判定 Webhook 事件是否允许手工重放，`.exhaustive()` 保证 4 状态全覆盖。 */
export function decideWebhookReplay(status: WebhookEventStatus): WebhookReplayDecision {
  return match(status)
    .with(...WEBHOOK_REPLAY_ALLOWED_STATUSES, () => ({ kind: 'allow' as const }))
    .with('processing', 'processed', (currentStatus) => ({
      kind: 'conflict' as const,
      currentStatus,
    }))
    .exhaustive()
}

/** 纯函数核心：纳秒转毫秒并保留 2 位小数，NaN / 非有限值 / 负数一律钳制为 0。 */
export function nsToRoundedMs(ns: number): number {
  if (!Number.isFinite(ns)) {
    return 0
  }
  const ms = Math.max(0, ns) / 1_000_000
  return Math.round(ms * 100) / 100
}

/**
 * 纯函数核心：按进程累计 CPU 时间与运行时长估算 CPU 占用率（保留 1 位小数）。
 * 运行时长非正或输入非法时返回 0，结果严格非负。
 */
export function computeCpuUsagePercent(
  userMicros: number,
  systemMicros: number,
  uptimeSeconds: number,
): number {
  if (
    !Number.isFinite(userMicros) ||
    !Number.isFinite(systemMicros) ||
    !Number.isFinite(uptimeSeconds) ||
    uptimeSeconds <= 0
  ) {
    return 0
  }
  const totalMicros = Math.max(0, userMicros) + Math.max(0, systemMicros)
  const rawPercent = (totalMicros / (uptimeSeconds * 1_000_000)) * 100
  if (!Number.isFinite(rawPercent)) {
    return 0
  }
  const rounded = Math.round(rawPercent * 10) / 10
  return Number.isFinite(rounded) ? Math.max(0, rounded) : 0
}

/** Webhook 事件摘要读模型行：契约 DTO 的时间字段替换为 `Temporal.Instant`。 */
export type WebhookEventSummaryRow = WithInstant<WebhookEventSummary, 'receivedAt' | 'processedAt'>

/** Webhook 事件详情读模型行：契约 DTO 的时间字段替换为 `Temporal.Instant`。 */
export type WebhookEventDetailRow = WithInstant<WebhookEventDetail, 'receivedAt' | 'processedAt'>

const SAFE_WEBHOOK_ERROR_MESSAGES = new Set([
  'Webhook 处理超时，已达到自动重试上限',
  'Webhook 处理超时，等待重试',
  'Webhook 业务处理失败，请查看服务端日志',
])
const SAFE_WEBHOOK_CODE_PATTERN = /^\[[A-Z0-9_]+\] 业务处理失败$/

/** 读端兜底脱敏：仅透传已知安全错误摘要与超时标记，拦截历史遗留原始堆栈或诊断原文。 */
function sanitizeWebhookDisplayError(lastError: string | null): string | null {
  if (lastError === null) {
    return null
  }
  if (SAFE_WEBHOOK_ERROR_MESSAGES.has(lastError) || SAFE_WEBHOOK_CODE_PATTERN.test(lastError)) {
    return lastError
  }
  return 'Webhook 业务处理失败，请查看服务端日志'
}

const mapWebhookEventSummary = createRowMapper(WebhookEventSummarySchema, [
  'receivedAt',
  'processedAt',
])
const mapWebhookEventDetail = createRowMapper(WebhookEventDetailSchema, [
  'receivedAt',
  'processedAt',
])

/** 纯函数核心：Webhook 事件行 → 列表摘要 DTO（白名单投影 + 读端安全脱敏 + 时间转 ISO）。 */
export function toWebhookEventSummary(row: WebhookEventSummaryRow): WebhookEventSummary {
  return mapWebhookEventSummary({
    ...row,
    lastError: sanitizeWebhookDisplayError(row.lastError),
  })
}

/** 纯函数核心：Webhook 事件行 → 详情 DTO（白名单投影 + 读端安全脱敏 + 时间转 ISO）。 */
export function toWebhookEventDetail(row: WebhookEventDetailRow): WebhookEventDetail {
  return mapWebhookEventDetail({
    ...row,
    lastError: sanitizeWebhookDisplayError(row.lastError),
  })
}
