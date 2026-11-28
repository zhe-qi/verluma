import { createRowMapper } from '#shared/row-types'
import { AuditLogSchema, LoginLogSchema } from '@verluma/contract'

/** 纯函数核心：审计日志行 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export const toAuditLog = createRowMapper(AuditLogSchema, ['createdAt'])

/** 纯函数核心：登录日志行 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export const toLoginLog = createRowMapper(LoginLogSchema, ['createdAt'])

/** 日志保留天数合法区间（下限 7 天、上限 3650 天） */
const RETENTION_DAYS_MIN = 7
const RETENTION_DAYS_MAX = 3650

/**
 * 纯函数核心：解析系统参数中的日志保留天数。
 * 仅接受纯十进制正整数（正则 `^\d+$`），`'0'`、负数、十六进制、科学计数法、浮点与乱码
 * 一律回退至 `fallback`（绝不把 `'0'` / 负数夹取成 7 天而造成误删）；
 * 合法正整数再按 `[7, 3650]` 区间夹取。
 */
export function parseRetentionDays(raw: string | undefined, fallback = 90): number {
  if (raw === undefined) {
    return fallback
  }
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    return fallback
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback
  }
  return Math.min(RETENTION_DAYS_MAX, Math.max(RETENTION_DAYS_MIN, parsed))
}
