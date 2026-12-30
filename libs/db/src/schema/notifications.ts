import { isNull } from 'drizzle-orm'
import { index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import { pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'
import { notificationCategoryEnum } from './enums.ts'

/** 个人站内信表（写扩散模型：面向具体接收人的异步任务与安全事件通知） */
export const userNotifications = pgTable(
  'user_notifications',
  {
    id: uuidV7PrimaryKey(),
    createdAt: pgInstantNow('created_at'),
    recipientId: uuid('recipient_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    category: notificationCategoryEnum('category').notNull().default('system'),
    title: text('title').notNull(),
    content: text('content').notNull(),
    actionUrl: text('action_url'),
    meta: jsonb('meta').$type<Record<string, unknown> | null>(),
    readAt: pgInstant('read_at'),
  },
  (table) => [
    index('user_notifications_retention_idx').on(table.createdAt, table.id),
    index('user_notifications_recipient_created_idx').on(
      table.recipientId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('user_notifications_recipient_unread_idx')
      .on(table.recipientId, table.createdAt.desc())
      .where(isNull(table.readAt)),
  ],
)
