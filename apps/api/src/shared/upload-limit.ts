import { type ParamValueType } from '@verluma/contract'

export const UPLOAD_MAX_MB_PARAM_KEY = 'sys.upload_max_mb' as const
export const BYTES_PER_MIB = 1024 * 1024
export const DEFAULT_UPLOAD_MAX_MB = 20
const MIN_UPLOAD_MAX_MB = 1
const MAX_UPLOAD_MAX_MB = 1024

/**
 * 写入校验与上传消费共用规则源：
 * 仅接受 `valueType === 'number'` 且落在 `[1, 1024]` MiB 区间内的纯十进制正整数。
 */
export function parseConfiguredUploadMaxMb(
  value: string,
  valueType: ParamValueType,
): number | null {
  if (valueType !== 'number') {
    return null
  }
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) {
    return null
  }
  const mb = Number(trimmed)
  if (!Number.isSafeInteger(mb) || mb < MIN_UPLOAD_MAX_MB || mb > MAX_UPLOAD_MAX_MB) {
    return null
  }
  return mb
}
