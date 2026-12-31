import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

import { pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuidV7PrimaryKey(),
    taskName: text('task_name').notNull(),
    subjectId: uuid('subject_id').notNull(),
    dedupeKey: text('dedupe_key'),
    input: jsonb('input').$type<Record<string, unknown>>().notNull(),
    traceId: text('trace_id'),
    createdAt: pgInstantNow('created_at'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: pgInstantNow('next_attempt_at'),
    deliveredAt: pgInstant('delivered_at'),
    lastError: text('last_error'),
  },
  (t) => [
    check('outbox_events_attempts_non_negative', sql`${t.attempts} >= 0`),
    check('outbox_events_input_object', sql`jsonb_typeof(${t.input}) = 'object'`),
    uniqueIndex('outbox_events_pending_dedupe_uq')
      .on(t.taskName, t.dedupeKey)
      .where(sql`${t.deliveredAt} IS NULL AND ${t.dedupeKey} IS NOT NULL`),
    index('outbox_events_due_idx')
      .on(t.nextAttemptAt, t.id)
      .where(sql`${t.deliveredAt} IS NULL`),
    index('outbox_events_delivered_idx')
      .on(t.deliveredAt)
      .where(sql`${t.deliveredAt} IS NOT NULL`),
  ],
)
