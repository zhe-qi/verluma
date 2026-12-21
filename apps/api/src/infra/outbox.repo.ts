import { inArray, sql } from 'drizzle-orm'

import { outboxEvents } from '@verluma/db/schema'

import { type DbServiceShape } from './db.layer.ts'

export interface ClaimedWorkflowIntent {
  id: string
  task_name: string
  input: Record<string, unknown>
  trace_id: string | null
  attempts: number
}

// 领取语句提交即释放行锁；领取次数是单调递增的围栏，旧投递者不能确认新租约。
export function claimWorkflowIntents(
  db: DbServiceShape,
  names: readonly string[],
  ids?: readonly string[],
) {
  return db.executeRows<ClaimedWorkflowIntent>(sql`
    WITH picked AS (
      SELECT id FROM outbox_events
      WHERE delivered_at IS NULL AND next_attempt_at <= statement_timestamp()
        AND ${inArray(outboxEvents.taskName, [...names])}
        AND ${ids === undefined ? sql`TRUE` : inArray(outboxEvents.id, [...ids])}
      ORDER BY next_attempt_at, id LIMIT 32 FOR UPDATE SKIP LOCKED
    )
    UPDATE outbox_events o SET attempts = attempts + 1,
      next_attempt_at = statement_timestamp() + interval '2 minutes'
    FROM picked WHERE o.id = picked.id
    RETURNING o.id, o.task_name, o.input, o.trace_id, o.attempts
  `)
}

export function finishWorkflowIntent(
  db: DbServiceShape,
  row: ClaimedWorkflowIntent,
  error: string | null,
  rejected = false,
) {
  const update =
    error === null || rejected
      ? sql`delivered_at = statement_timestamp(), last_error = ${error}`
      : sql`last_error = ${error}, next_attempt_at = statement_timestamp()
        + make_interval(secs => ${Math.min(3600, 2 ** Math.min(row.attempts, 12))}::int)`
  return db.executeRows<{ id: string }>(sql`UPDATE outbox_events SET ${update}
    WHERE id = ${row.id}::uuid AND delivered_at IS NULL AND attempts = ${row.attempts}
    RETURNING id`)
}

export function readOutboxBacklog(db: DbServiceShape) {
  return db.executeRows<{ pending: number; oldest_ms: number }>(sql`
    SELECT count(*)::float8 AS pending,
      coalesce(extract(epoch FROM (statement_timestamp() - min(created_at))) * 1000, 0)::float8 AS oldest_ms
    FROM outbox_events WHERE delivered_at IS NULL
  `)
}

export function pruneDeliveredIntents(db: DbServiceShape) {
  return db.executeRows(sql`
    WITH expired AS (
      SELECT id FROM outbox_events WHERE delivered_at < statement_timestamp() - interval '7 days'
      ORDER BY delivered_at LIMIT 500 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM outbox_events o USING expired WHERE o.id = expired.id RETURNING 1
  `)
}
