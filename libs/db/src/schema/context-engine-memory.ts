import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { baseColumns, pgInstant, pgInstantNow } from '../columns.ts'
import { users } from './auth.ts'

// 独立偏好由本人确认，删除会话不删除偏好。远端永远只见随机生成的两个标识。
export const memoryOwners = pgTable(
  'memory_owners',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'restrict' }),
    bank: uuid('bank').notNull().unique(),
    version: integer('version').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: baseColumns.createdAt,
  },
  (t) => [check('memory_owner_version', sql`${t.version} >= 0`)],
)

export const memorySources = pgTable(
  'memory_sources',
  {
    document: uuid('document').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => memoryOwners.userId, { onDelete: 'restrict' }),
    version: integer('version').notNull(),
    preference: text('preference'),
    createdAt: baseColumns.createdAt,
    syncedAt: pgInstant('synced_at'),
    revokedAt: pgInstant('revoked_at'),
    cleanedAt: pgInstant('cleaned_at'),
    claim: uuid('claim'),
    nextAttempt: pgInstantNow('next_attempt'),
  },
  (t) => [
    unique('memory_sources_version').on(t.userId, t.version),
    uniqueIndex('memory_sources_current')
      .on(t.userId)
      .where(sql`${t.revokedAt} IS NULL`),
    index('memory_sources_due')
      .on(t.nextAttempt, t.document)
      .where(sql`${t.cleanedAt} IS NULL`),
    check(
      'memory_sources_lifecycle',
      sql`${t.version} > 0 AND (
    (${t.revokedAt} IS NULL AND ${t.cleanedAt} IS NULL AND ${t.preference} IS NOT NULL
      AND ${t.preference} IN ('table','list','examples','definition','checklist','summary'))
    OR (${t.revokedAt} IS NOT NULL AND ${t.preference} IS NULL))`,
    ),
  ],
)
