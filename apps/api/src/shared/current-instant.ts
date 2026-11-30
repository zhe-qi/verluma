import { Clock, Effect } from 'effect'

/** 每次执行时读取当前 Effect 时钟，使写入时间与测试时钟一致。 */
export const currentInstant = Effect.map(Clock.currentTimeMillis, (ms) =>
  Temporal.Instant.fromEpochMilliseconds(ms),
)
