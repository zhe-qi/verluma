import { index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

import { pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { idempotencyStatusEnum } from './enums.ts'

/** 写操作 `Idempotency-Key` 三态幂等表（`in_flight | succeeded | failed`，默认 24h TTL） */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuidV7PrimaryKey(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: idempotencyStatusEnum('status').notNull().default('in_flight'),
    leaseToken: uuid('lease_token'),
    responseStatus: integer('response_status'),
    responseHeaders: jsonb('response_headers').$type<Record<string, string> | null>(),
    responseBody: jsonb('response_body').$type<unknown>(),
    expiresAt: pgInstant('expires_at').notNull(),
    createdAt: pgInstantNow('created_at'),
    updatedAt: pgInstantNow('updated_at'),
  },
  (table) => [
    uniqueIndex('idempotency_keys_scope_key_uq').on(table.scope, table.key),
    index('idempotency_keys_expires_at_idx').on(table.expiresAt),
  ],
)
