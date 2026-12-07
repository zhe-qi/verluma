import { sql } from 'drizzle-orm'
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'

const CLEANUP_BATCH_SIZE = 500
const CLEANUP_MAX_BATCHES = 20

/** 每批独立提交。达到上限后把剩余记录留给下次运行。 */
export const drainCleanupBatches = Effect.fnUntraced(function* <E, R>(
  deleteBatch: (limit: number) => Effect.Effect<number, E, R>,
) {
  let total = 0
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
    const deleted = yield* deleteBatch(CLEANUP_BATCH_SIZE)
    total += deleted
    if (deleted < CLEANUP_BATCH_SIZE) {
      break
    }
  }
  return total
})

/** 按时间和主键稳定选取候选，跳过其他事务正在处理的记录。 */
export const deleteExpiredBatch = Effect.fnUntraced(function* (
  table: PgTable & { id: AnyPgColumn },
  timestamp: AnyPgColumn,
  cutoff: Temporal.Instant,
  limit: number,
) {
  const db = yield* DbService
  const deleted = yield* db.executeRows<{ id: string }>(sql`
    WITH victims AS (
      SELECT ${table.id} FROM ${table}
      WHERE ${timestamp} < ${cutoff.toString()}::timestamptz
      ORDER BY ${timestamp}, ${table.id}
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${table} USING victims
    WHERE ${table.id} = victims.id
    RETURNING ${table.id}
  `)
  return deleted.length
})
