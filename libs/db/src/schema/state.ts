import { bigint, index, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import { pgInstant, uuidV7PrimaryKey } from '../columns.ts'

// 共享状态沿用认证域的全局用户标识。业务缓存键由调用方携带租户作用域。
export const stateEntries = pgTable(
  'state_entries',
  {
    key: text('key').primaryKey(),
    value: text('value').notNull(),
    expiresAt: pgInstant('expires_at'),
  },
  (t) => [index('state_entries_expiry_idx').on(t.expiresAt)],
)

export const stateSessions = pgTable(
  'state_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    token: text('token').notNull().unique(),
    payload: text('payload').notNull(),
    publicKey: text('public_key'),
    refreshSlot: bigint('refresh_slot', { mode: 'number' }).notNull().default(0),
    expiresAt: pgInstant('expires_at').notNull(),
  },
  (t) => [
    index('state_sessions_user_idx').on(t.userId, t.expiresAt),
    index('state_sessions_expiry_idx').on(t.expiresAt),
  ],
)

export const stateEvents = pgTable(
  'state_events',
  {
    id: uuidV7PrimaryKey(),
    channel: text('channel').notNull(),
    message: text('message').notNull(),
    expiresAt: pgInstant('expires_at').notNull(),
  },
  (t) => [index('state_events_expiry_idx').on(t.expiresAt)],
)

export const stateLeases = pgTable(
  'state_leases',
  {
    resource: text('resource').primaryKey(),
    owner: uuid('owner').notNull(),
    expiresAt: pgInstant('expires_at').notNull(),
  },
  (t) => [index('state_leases_expiry_idx').on(t.expiresAt)],
)

export const stateUsage = pgTable(
  'state_usage',
  {
    key: text('key').primaryKey(),
    subject: text('subject').notNull(),
    kind: text('kind').notNull(),
    units: bigint('units', { mode: 'number' }).notNull(),
    expiresAt: pgInstant('expires_at').notNull(),
  },
  (t) => [
    index('state_usage_subject_idx').on(t.subject, t.kind, t.expiresAt),
    index('state_usage_expiry_idx').on(t.expiresAt),
  ],
)
