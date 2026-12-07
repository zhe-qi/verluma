import type { ParamValueType } from '@verluma/contract'

export const LOGIN_MAX_FAILURES_KEY = 'sys.login_max_failures'
export const LOGIN_LOCK_MINUTES_KEY = 'sys.login_lock_minutes'

export function parseLoginLockoutValue(
  key: typeof LOGIN_MAX_FAILURES_KEY | typeof LOGIN_LOCK_MINUTES_KEY,
  value: string,
  valueType: ParamValueType,
): number | null {
  const trimmed = value.trim()
  if (valueType !== 'number' || !/^\d+$/.test(trimmed)) {
    return null
  }
  const parsed = Number(trimmed)
  // 分钟还要转换成毫秒用于锁过期时间。
  const limit =
    key === LOGIN_LOCK_MINUTES_KEY
      ? Math.floor(Number.MAX_SAFE_INTEGER / 60_000)
      : Number.MAX_SAFE_INTEGER
  return parsed >= 1 && parsed <= limit ? parsed : null
}
