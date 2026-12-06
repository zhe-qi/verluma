import { isNull, sql } from 'drizzle-orm'
import { boolean, index, jsonb, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core'

import {
  baseColumns,
  pgInstant,
  pgInstantNow,
  softDeleteColumns,
  uuidV7PrimaryKey,
} from '../columns.ts'
import { users } from './auth.ts'
import {
  noticeStatusEnum,
  noticeTargetScopeEnum,
  noticeTypeEnum,
  notificationCategoryEnum,
} from './enums.ts'

/** 系统公告表（读扩散模型：按全体/部门/角色过滤展示，避免发布全员公告时写放大） */
export const notices = pgTable(
  'notices',
  {
    ...baseColumns,
    ...softDeleteColumns,
    title: text('title').notNull(),
    content: text('content').notNull(),
    noticeType: noticeTypeEnum('notice_type').notNull().default('announcement'),
    status: noticeStatusEnum('status').notNull().default('draft'),
    targetScope: noticeTargetScopeEnum('target_scope').notNull().default('all'),
    targetDepartmentIds: uuid('target_department_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    targetRoleIds: uuid('target_role_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    isPinned: boolean('is_pinned').notNull().default(false),
    publishedAt: pgInstant('published_at'),
    revokedAt: pgInstant('revoked_at'),
    publisherId: uuid('publisher_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    index('notices_status_pinned_published_idx')
      .on(table.status, table.isPinned, table.publishedAt)
      .where(isNull(table.deletedAt)),
    index('notices_active_created_idx').on(table.createdAt).where(isNull(table.deletedAt)),
    index('notices_publisher_id_idx').on(table.publisherId),
  ],
)

/** 公告已读回执表（复合主键天然幂等去重，支撑已读人数统计与个人未读角标） */
export const noticeReads = pgTable(
  'notice_reads',
  {
    noticeId: uuid('notice_id')
      .notNull()
      .references(() => notices.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    readAt: pgInstantNow('read_at'),
  },
  (table) => [
    primaryKey({ name: 'notice_reads_pk', columns: [table.noticeId, table.userId] }),
    index('notice_reads_user_id_idx').on(table.userId),
  ],
)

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
