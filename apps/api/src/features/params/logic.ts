import { match } from 'ts-pattern'

import { LOG_RETENTION_KEYS, parseConfiguredRetentionDays } from '#shared/log-retention'
import {
  LOGIN_MAX_FAILURES_KEY,
  LOGIN_LOCK_MINUTES_KEY,
  parseLoginLockoutValue,
} from '#shared/login-lockout'
import { createRowMapper } from '#shared/row-types'
import { UPLOAD_MAX_MB_PARAM_KEY, parseConfiguredUploadMaxMb } from '#shared/upload-limit'
import {
  decodeCursor,
  ParamSchema,
  PublicParamSchema,
  SITE_NAME_PARAM_KEY,
  SiteNameSchema,
  type ParamValueType,
} from '@verluma/contract'

/** 纯函数核心：系统参数行 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export const toParam = createRowMapper(ParamSchema, ['createdAt', 'updatedAt'])

/**
 * 公开参数读模型：前端只允许看到 `key` / `value` / `valueType`，其余字段不下发。
 */
export const toClientParam = createRowMapper(PublicParamSchema)

/**
 * 纯函数校验系统参数值是否符合声明的 `valueType`（`string | number | boolean | json`）。
 * 使用 `.exhaustive()` 确保未来新增参数类型时由编译器强制补齐校验分支。
 */
export function isValidParamValueForType(value: string, valueType: ParamValueType): boolean {
  return match(valueType)
    .with('string', () => true)
    .with('number', () => value.trim().length > 0 && Number.isFinite(Number(value)))
    .with('boolean', () => value === 'true' || value === 'false')
    .with('json', () => {
      try {
        JSON.parse(value)
        return true
      } catch {
        return false
      }
    })
    .exhaustive()
}

export const AI_CONVERSATION_RETENTION_DAYS_KEY = 'sys.ai_conversation_retention_days'

/** AI 会话保留期沿用独立策略，缺失或非法时取 180 天，正整数限制在允许区间。 */
export function parseAiConversationRetentionDays(raw: string | undefined): number {
  const configured = parseConfiguredRetentionDays(raw ?? '', 'number')
  if (configured !== null) {
    return configured
  }
  // 兼容旧库中带空白或超出区间的值，新写入只接受规范格式。
  const value = raw?.trim()
  const days = Number(value)
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(days) || days < 1) {
    return 180
  }
  return Math.min(3650, Math.max(7, days))
}

export function parseSiteName(value: string, valueType: ParamValueType): string | null {
  if (valueType !== 'string') {
    return null
  }
  return SiteNameSchema.safeParse(value).data ?? null
}

export function isValidParamValue(key: string, value: string, valueType: ParamValueType): boolean {
  if (key === SITE_NAME_PARAM_KEY) {
    return parseSiteName(value, valueType) !== null
  }
  if (
    key === AI_CONVERSATION_RETENTION_DAYS_KEY ||
    Object.values(LOG_RETENTION_KEYS).some((retentionKey) => key === retentionKey)
  ) {
    return parseConfiguredRetentionDays(value, valueType) !== null
  }
  if (key === LOGIN_MAX_FAILURES_KEY || key === LOGIN_LOCK_MINUTES_KEY) {
    return parseLoginLockoutValue(key, value, valueType) !== null
  }
  if (key === UPLOAD_MAX_MB_PARAM_KEY) {
    return parseConfiguredUploadMaxMb(value, valueType) !== null
  }
  return isValidParamValueForType(value, valueType)
}

/**
 * 纯函数核心：私有系统参数值脱敏后再落入审计日志，
 * 防止同部门持有 `audit:read` 的成员跨权限窥探内部凭据 / 配置。
 */
export function sanitizeParamSnapshot(param: ReturnType<typeof toParam>): Record<string, unknown> {
  return {
    ...param,
    value: param.isPublic ? param.value : '[REDACTED_PRIVATE_PARAM]',
  }
}

/**
 * 已解码的系统参数 keyset 游标：按排序键区分为字符串键（`key`）与时间键（`createdAt`），
 * 时间已在纯核心解析为 `Temporal.Instant`，repo 侧无需再做兜底解析。
 */
export type DecodedParamCursor =
  | { readonly sortBy: 'key'; readonly value: string; readonly id: string }
  | { readonly sortBy: 'createdAt'; readonly value: Temporal.Instant; readonly id: string }

/** 游标解析结果：首页（无游标）/ 有效游标 / 非法游标，由壳层映射为 `INVALID_CURSOR` */
export type ParamCursorParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'decoded'; readonly cursor: DecodedParamCursor }
  | { readonly kind: 'invalid' }

/**
 * 纯函数核心：解码并校验 keyset 游标。
 * 按 `key` 排序保留字符串游标值；按 `createdAt` 排序严格解析为 `Temporal.Instant`，非法时间归为 `invalid`。
 */
export function parseParamCursor(
  cursor: string | undefined,
  sortBy: 'createdAt' | 'key',
): ParamCursorParseResult {
  if (!cursor) {
    return { kind: 'none' }
  }
  const parsed = decodeCursor(cursor)
  if (!parsed || (typeof parsed.sortByVal !== 'string' && typeof parsed.sortByVal !== 'number')) {
    return { kind: 'invalid' }
  }
  if (sortBy === 'key') {
    return {
      kind: 'decoded',
      cursor: { sortBy: 'key', value: String(parsed.sortByVal), id: parsed.id },
    }
  }
  try {
    const instant = Temporal.Instant.from(String(parsed.sortByVal))
    return { kind: 'decoded', cursor: { sortBy: 'createdAt', value: instant, id: parsed.id } }
  } catch {
    return { kind: 'invalid' }
  }
}
