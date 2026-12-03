/** Better Auth 可能返回 Date 或带时区的时间文本，非法值表示会话不可用。 */
export function parseSessionExpiry(value: unknown): Temporal.Instant | null {
  if (!(value instanceof Date) && typeof value !== 'string') {
    return null
  }
  try {
    return value instanceof Date ? value.toTemporalInstant() : Temporal.Instant.from(value)
  } catch {
    return null
  }
}
