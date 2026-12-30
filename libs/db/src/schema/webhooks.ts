import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core'

import { pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { webhookEventStatusEnum } from './enums.ts'

/** 第三方 Webhook 验签落库与幂等去重表 */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuidV7PrimaryKey(),
    provider: text('provider').notNull(),
    merchantAccount: text('merchant_account').notNull(),
    eventId: text('event_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: webhookEventStatusEnum('status').notNull().default('received'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    failureRetryable: boolean('failure_retryable').notNull().default(false),
    receivedAt: pgInstantNow('received_at'),
    processingStartedAt: pgInstant('processing_started_at'),
    processedAt: pgInstant('processed_at'),
  },
  (table) => [
    check('webhook_events_attempts_non_negative', sql`${table.attempts} >= 0`),
    uniqueIndex('webhook_events_dedup_uq').on(table.provider, table.merchantAccount, table.eventId),
    index('webhook_events_received_idx').on(table.receivedAt, table.id),
    index('webhook_events_reconcile_idx').on(table.status, table.receivedAt),
  ],
)

/** 第三方 Webhook 持久去重墓碑表（清理过期载荷后仍保留上游三元组身份，防止超期重放触发重复副作用） */
export const webhookEventDedups = pgTable(
  'webhook_event_dedups',
  {
    provider: text('provider').notNull(),
    merchantAccount: text('merchant_account').notNull(),
    eventId: text('event_id').notNull(),
    receivedAt: pgInstantNow('received_at'),
  },
  (table) => [
    primaryKey({
      name: 'webhook_event_dedups_pk',
      columns: [table.provider, table.merchantAccount, table.eventId],
    }),
  ],
)
