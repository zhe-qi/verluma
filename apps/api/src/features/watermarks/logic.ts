import { match } from 'ts-pattern'

import { createRowMapper } from '#shared/row-types'
import {
  WATERMARK_TRACE_CODE_PATTERN,
  WatermarkTraceDetailSchema,
  type WatermarkTamperReason,
} from '@verluma/contract'

/** 无易混淆字符编码表（剔除 0/O/1/I/L/U，共 30 字符，30^8 ≈ 6.56×10^11 空间） */
const WATERMARK_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
export const WATERMARK_CODE_PREFIX = 'WM-'
export const WATERMARK_CODE_RANDOM_LENGTH = 8

/** 4 字节大端无符号载荷 ID 上界（对齐 PostgreSQL integer identity 正整数范围） */
export const WATERMARK_PAYLOAD_ID_MIN = 1
export const WATERMARK_PAYLOAD_ID_MAX = 2_147_483_647

/** 同会话同页面追踪码复用的缓存 TTL（10 分钟） */
export const WATERMARK_ISSUE_CACHE_TTL_SECONDS = 600
/** 单用户签发接口每分钟最大频率（防刷写表） */
const WATERMARK_ISSUE_RATE_LIMIT_PER_MIN = 30
/** 篡改上报：同一 (用户, 追踪码, 原因) 60 秒内仅落库 1 条审计日志 */
export const WATERMARK_TAMPER_DEDUP_TTL_SECONDS = 60
/** 篡改上报：单用户每分钟最多落库 5 条审计日志 */
export const WATERMARK_TAMPER_USER_LIMIT_PER_MIN = 5

const MAX_TAMPER_DETAIL_KEYS = 12

/** 纯函数核心：数据库联表行 → 完整溯源详情 DTO（零校验开销白名单投影） */
export const toWatermarkTraceDetail = createRowMapper(WatermarkTraceDetailSchema, [
  'issuedAt',
  'createdAt',
])

/**
 * 纯函数核心：从至少 16 字节随机熵编码短追踪码（`WM-XXXXXXXX`）。
 * 使用双字节无符号整数取模以将模偏置压到 < 0.05%，输出严禁含任何 PII。
 */
export function formatTraceCodeFromBytes(bytes: Uint8Array): string {
  const requiredBytes = WATERMARK_CODE_RANDOM_LENGTH * 2
  if (bytes.length < requiredBytes) {
    throw new RangeError(`编码追踪码至少需要 ${requiredBytes} 字节随机熵`)
  }
  const alphabetLen = WATERMARK_CODE_ALPHABET.length
  let suffix = ''
  for (let index = 0; index < WATERMARK_CODE_RANDOM_LENGTH; index += 1) {
    const high = bytes[index * 2]!
    const low = bytes[index * 2 + 1]!
    const value = ((high << 8) | low) % alphabetLen
    suffix += WATERMARK_CODE_ALPHABET[value]!
  }
  return `${WATERMARK_CODE_PREFIX}${suffix}`
}

/** 纯函数核心：校验字符串是否为合法短追踪码 */
export function isValidTraceCode(code: string): boolean {
  return WATERMARK_TRACE_CODE_PATTERN.test(code)
}

/** 纯函数核心：将正整数 `payloadId` 编码为 4 字节大端字节序（供盲水印引擎嵌入） */
export function encodePayloadIdBytes(payloadId: number): Uint8Array {
  if (
    !Number.isInteger(payloadId) ||
    payloadId < WATERMARK_PAYLOAD_ID_MIN ||
    payloadId > WATERMARK_PAYLOAD_ID_MAX
  ) {
    throw new RangeError(
      `盲水印 payloadId 必须为 [${WATERMARK_PAYLOAD_ID_MIN}, ${WATERMARK_PAYLOAD_ID_MAX}] 区间整数`,
    )
  }
  const buffer = new Uint8Array(4)
  buffer[0] = (payloadId >>> 24) & 0xff
  buffer[1] = (payloadId >>> 16) & 0xff
  buffer[2] = (payloadId >>> 8) & 0xff
  buffer[3] = payloadId & 0xff
  return buffer
}

/** 纯函数核心：从 4 字节大端字节序还原 `payloadId`，非法值返回 `null` */
export function decodePayloadIdBytes(bytes: Uint8Array): number | null {
  if (bytes.length !== 4) {
    return null
  }
  const value =
    ((bytes[0]! << 24) >>> 0) + ((bytes[1]! << 16) >>> 0) + ((bytes[2]! << 8) >>> 0) + bytes[3]!
  if (value < WATERMARK_PAYLOAD_ID_MIN || value > WATERMARK_PAYLOAD_ID_MAX) {
    return null
  }
  return value
}

/** 纯函数核心：清洗页面路径，剥离查询串与锚点并截断至 256 字符 */
export function normalizeWatermarkPagePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('export:')) {
    return trimmed.slice(0, 256)
  }
  const withoutHash = trimmed.split('#', 1)[0] ?? trimmed
  const withoutQuery = withoutHash.split('?', 1)[0] ?? withoutHash
  const collapsed = withoutQuery.replaceAll(/\/{2,}/g, '/')
  return (collapsed.startsWith('/') ? collapsed : `/${collapsed}`).slice(0, 256)
}

export type TamperOwnershipDecision =
  | { readonly kind: 'missing' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'allowed' }

/** 纯函数核心：校验篡改上报中的追踪码是否归属于当前上报人（防伪造他人追踪码栽赃审计） */
export function evaluateTamperOwnership(
  record: { readonly userId: string | null } | null,
  actorId: string,
): TamperOwnershipDecision {
  if (!record) {
    return { kind: 'missing' }
  }
  if (record.userId !== actorId) {
    return { kind: 'forbidden' }
  }
  return { kind: 'allowed' }
}

export type TamperThrottleDecision = { readonly kind: 'record' } | { readonly kind: 'throttled' }

/** 纯函数核心：判定篡改上报是否触发同类去重或用户频控限流 */
export function evaluateTamperThrottle(
  dedupCount: number,
  userMinuteCount: number,
): TamperThrottleDecision {
  if (dedupCount > 1 || userMinuteCount > WATERMARK_TAMPER_USER_LIMIT_PER_MIN) {
    return { kind: 'throttled' }
  }
  return { kind: 'record' }
}

export type IssueRateLimitDecision = { readonly kind: 'allowed' } | { readonly kind: 'limited' }

/** 纯函数核心：判定用户签发频率是否超限 */
export function evaluateIssueRateLimit(minuteCount: number): IssueRateLimitDecision {
  return minuteCount > WATERMARK_ISSUE_RATE_LIMIT_PER_MIN
    ? { kind: 'limited' }
    : { kind: 'allowed' }
}

/** 纯函数核心：裁剪篡改诊断明细，防止恶意客户端向审计快照塞入超大载荷 */
export function sanitizeTamperDetail(
  detail: Readonly<Record<string, string | number | boolean | null>> | undefined,
): Record<string, string | number | boolean | null> | null {
  if (!detail) {
    return null
  }
  const entries = Object.entries(detail).slice(0, MAX_TAMPER_DETAIL_KEYS)
  if (entries.length === 0) {
    return null
  }
  const sanitized: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of entries) {
    const cleanKey = key.trim().slice(0, 64)
    if (cleanKey.length === 0) {
      continue
    }
    sanitized[cleanKey] = typeof value === 'string' ? value.slice(0, 256) : value
  }
  return Object.keys(sanitized).length > 0 ? sanitized : null
}

/** 构造导出场景的水印 `pagePath` 标识 */
export function buildExportWatermarkPagePath(jobType: string): string {
  return `export:${jobType}`
}

/** 构造同会话同页面水印复用缓存键 */
export function buildWatermarkIssueCacheKey(
  userId: string,
  sessionId: string | null,
  pagePath: string,
): string {
  return `wm:issue:${userId}:${sessionId ?? 'nosess'}:${pagePath}`
}

/** 构造单用户签发频控键 */
export function buildWatermarkIssueRateKey(userId: string): string {
  return `wm:rate:issue:${userId}`
}

/** 构造篡改上报同类去重冷却键 */
export function buildWatermarkTamperDedupKey(
  userId: string,
  traceCode: string,
  reason: WatermarkTamperReason,
): string {
  return `wm:tamper:dedup:${userId}:${traceCode}:${reason}`
}

/** 构造篡改上报单用户分钟频控键 */
export function buildWatermarkTamperUserRateKey(userId: string): string {
  return `wm:tamper:rate:${userId}`
}

export type LookupWatermarkQuery =
  | { readonly kind: 'traceCode'; readonly value: string }
  | { readonly kind: 'payloadId'; readonly value: number }
  | { readonly kind: 'fileSha256'; readonly value: string }

/** 纯函数核心：将反查入参归一化为单一判别查询计划（按优先级 traceCode > payloadId > fileSha256） */
export function resolveLookupQuery(input: {
  readonly traceCode?: string
  readonly payloadId?: number
  readonly fileSha256?: string
}): LookupWatermarkQuery | null {
  return match(input)
    .when(
      (v): v is { readonly traceCode: string } => v.traceCode !== undefined,
      ({ traceCode }) => ({ kind: 'traceCode' as const, value: traceCode }),
    )
    .when(
      (v): v is { readonly payloadId: number } => v.payloadId !== undefined,
      ({ payloadId }) => ({ kind: 'payloadId' as const, value: payloadId }),
    )
    .when(
      (v): v is { readonly fileSha256: string } => v.fileSha256 !== undefined,
      ({ fileSha256 }) => ({ kind: 'fileSha256' as const, value: fileSha256 }),
    )
    .otherwise(() => null)
}
