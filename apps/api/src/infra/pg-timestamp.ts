import * as PgTypes from '@effect/sql-pg/PgTypes'
import { effectPgCodecs } from 'drizzle-orm/effect-postgres'
import { arrayCompatNormalize, textToDate } from 'drizzle-orm/pg-core/codecs'
import { Result } from 'effect'

/** PostgreSQL 二进制 timestamptz 从 2000-01-01 UTC 起按微秒计数。 */
const PG_EPOCH_MICROS = 946684800000000n
export function makePgTypes() {
  const types = PgTypes.makeRegistry()
  types.register(
    PgTypes.OID.timestamptz,
    {
      encode: (value) => PgTypes.encode(value, PgTypes.OID.timestamptz),
      decode: (bytes) =>
        Result.try({
          try: () => {
            const micros = new DataView(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength,
            ).getBigInt64(0)
            return Temporal.Instant.fromEpochNanoseconds(
              (PG_EPOCH_MICROS + micros) * 1000n,
            ).toString()
          },
          catch: () => new PgTypes.CodecError({ message: '无法解码 PostgreSQL 时间戳' }),
        }),
    },
    { arrayOid: PgTypes.OID.timestamptzArray },
  )
  return types
}

/** 自定义 pgInstant 直接读取完整时间文本，标准 date 模式按 Drizzle 契约解码为 Date。 */
export const pgCodecs = {
  ...effectPgCodecs,
  timestamptz: {
    ...effectPgCodecs.timestamptz,
    normalize: textToDate,
    normalizeArray: arrayCompatNormalize(textToDate),
  },
}
