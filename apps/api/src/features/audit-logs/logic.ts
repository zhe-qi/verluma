import { parseConfiguredRetentionDays } from '#shared/log-retention'
import { createRowMapper } from '#shared/row-types'
import {
  AuditLogSchema,
  AuditLogSummarySchema,
  LoginLogSchema,
  type ParamValueType,
} from '@verluma/contract'

/** 纯函数核心：审计日志行 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export const toAuditLogSummary = createRowMapper(AuditLogSummarySchema, ['createdAt'])
export const toAuditLog = createRowMapper(AuditLogSchema, ['createdAt'])

/** 纯函数核心：登录日志行 → 契约 DTO（时间统一转 ISO 8601 字符串） */
export const toLoginLog = createRowMapper(LoginLogSchema, ['createdAt'])

/** 仅缺失配置时采用默认保留期，null 表示该表必须跳过清理。 */
export function parseRetentionDays(
  param: { value: string; valueType: ParamValueType } | undefined,
): number | null {
  return param === undefined ? 90 : parseConfiguredRetentionDays(param.value, param.valueType)
}
