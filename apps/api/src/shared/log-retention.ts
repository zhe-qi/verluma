import { type ParamValueType } from '@verluma/contract'

export const LOG_RETENTION_KEYS = {
  audit: 'sys.audit_log_retention_days',
  login: 'sys.login_log_retention_days',
} as const

/** 写入与清理共用范围和格式，历史无效值不能产生删除截止时间。 */
export function parseConfiguredRetentionDays(
  value: string,
  valueType: ParamValueType,
): number | null {
  if (valueType !== 'number' || !/^\d+$/.test(value)) {
    return null
  }
  const days = Number(value)
  return days >= 7 && days <= 3650 ? days : null
}
