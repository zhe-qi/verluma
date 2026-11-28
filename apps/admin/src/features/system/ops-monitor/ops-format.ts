import { m } from '@/paraglide/messages.js'

/** 将秒数格式化为本地化的运行时长。 */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  const remainSeconds = seconds % 60

  if (days > 0) {
    return m.ops_duration_days({ days, hours, minutes })
  }
  if (hours > 0) {
    return m.ops_duration_hours({ hours, minutes, seconds: remainSeconds })
  }
  return m.ops_duration_minutes({ minutes, seconds: remainSeconds })
}

/** 将字节数格式化为保留 1 位小数的 MB。 */
export function formatBytesMb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`
}

/** 缓存键体积：小于 1KB 显示字节，其余显示保留 1 位小数的 KB。 */
export function formatKeySize(sizeBytes: number | null): string {
  if (sizeBytes === null) {
    return '—'
  }
  if (sizeBytes < 1_024) {
    return `${sizeBytes} B`
  }
  return `${(sizeBytes / 1_024).toFixed(1)} KB`
}

/** 将 TTL 秒数渲染为易读的剩余时间；-1 永不过期，-2 已过期。 */
export function formatTtl(ttlSeconds: number): string {
  if (ttlSeconds === -1) {
    return m.ops_ttl_never()
  }
  if (ttlSeconds === -2) {
    return m.ops_ttl_expired()
  }

  const seconds = Math.max(0, Math.floor(ttlSeconds))
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)

  if (days > 0) {
    return m.ops_ttl_days({ days, hours })
  }
  if (hours > 0) {
    return m.ops_ttl_hours({ hours, minutes })
  }
  if (minutes > 0) {
    return m.ops_ttl_minutes({ minutes, seconds: seconds % 60 })
  }
  return m.ops_ttl_seconds({ seconds })
}

/** 毫秒指标统一保留 2 位小数。 */
export function formatMs(value: number): string {
  return `${value.toFixed(2)} ms`
}

/** 百分比指标统一保留 1 位小数。 */
export function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`
}

/** 将使用率限制在 0~100 之间，避免异常数据撑破进度条。 */
export function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}
