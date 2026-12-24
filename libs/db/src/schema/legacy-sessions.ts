import { bigint, index, pgTable, text } from 'drizzle-orm/pg-core'

import { pgInstant } from '../columns.ts'

// 存量库保留旧表供维护窗口回退。运行时不再读写，新建工程不交付。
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
