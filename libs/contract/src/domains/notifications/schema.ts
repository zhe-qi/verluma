import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  EntityCreatedAtSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  nullableField,
} from '#core/primitives'
import { NoticeTypeSchema, NotificationCategorySchema } from '#enums'

export const UserNotificationSchema = z.object({
  id: EntityIdSchema,
  recipientId: UuidSchema.meta({ description: '接收人用户 ID' }),
  category: NotificationCategorySchema.meta({ description: '站内信业务分类' }),
  title: NonEmptyStringSchema.max(200).meta({ description: '站内信标题' }),
  content: NonEmptyStringSchema.max(5_000).meta({ description: '站内信正文内容' }),
  actionUrl: nullableField(z.string().max(500).meta({ description: '关联前端跳转路由路径' })),
  meta: nullableField(z.record(z.string(), z.unknown()).meta({ description: '业务扩展元数据' })),
  readAt: nullableField(IsoDateTimeSchema.meta({ description: '已读时间（UTC，NULL 表示未读）' })),
  createdAt: EntityCreatedAtSchema,
})
export type UserNotification = z.infer<typeof UserNotificationSchema>

export const UnreadSummaryOutputSchema = z.object({
  personalUnreadCount: z.int().min(0).meta({ description: '未读个人站内信数量' }),
  noticeUnreadCount: z.int().min(0).meta({ description: '未读系统公告数量' }),
  totalUnreadCount: z.int().min(0).meta({ description: '未读总数（站内信 + 系统公告）' }),
})
export type UnreadSummaryOutput = z.infer<typeof UnreadSummaryOutputSchema>

export const NOTIFICATION_SORT_BY = ['createdAt'] as const

export const ListNotificationsInputSchema = createOffsetQuerySchema(NOTIFICATION_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  unreadOnly: z.boolean().optional().meta({ description: '是否仅查询未读站内信' }),
  category: NotificationCategorySchema.optional().meta({ description: '按站内信分类筛选' }),
})
export type ListNotificationsInput = z.infer<typeof ListNotificationsInputSchema>

export const ListNotificationsOutputSchema = createOffsetPageSchema(UserNotificationSchema)
export type ListNotificationsOutput = z.infer<typeof ListNotificationsOutputSchema>

export const NotificationIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '站内信 ID' }),
})

export const MarkNotificationReadOutputSchema = z.object({
  id: UuidSchema.meta({ description: '站内信 ID' }),
  readAt: IsoDateTimeSchema.meta({ description: '已读时间（UTC）' }),
})
export type MarkNotificationReadOutput = z.infer<typeof MarkNotificationReadOutputSchema>

export const MarkAllNotificationsReadOutputSchema = z.object({
  updatedCount: z.int().min(0).meta({ description: '本次标记为已读的站内信数量' }),
})
export type MarkAllNotificationsReadOutput = z.infer<typeof MarkAllNotificationsReadOutputSchema>

export const InboxNoticeItemSchema = z.object({
  id: EntityIdSchema,
  title: NonEmptyStringSchema.max(200).meta({ description: '公告标题' }),
  noticeType: NoticeTypeSchema.meta({ description: '公告类型' }),
  isPinned: z.boolean().meta({ description: '是否置顶' }),
  publishedAt: nullableField(IsoDateTimeSchema.meta({ description: '发布时间（UTC）' })),
  publisherName: nullableField(z.string().meta({ description: '发布人姓名' })),
  isRead: z.boolean().meta({ description: '当前登录用户是否已读' }),
  readAt: nullableField(IsoDateTimeSchema.meta({ description: '当前登录用户已读时间（UTC）' })),
})
export type InboxNoticeItem = z.infer<typeof InboxNoticeItemSchema>

export const INBOX_NOTICE_SORT_BY = ['publishedAt'] as const

export const ListInboxNoticesInputSchema = createOffsetQuerySchema(INBOX_NOTICE_SORT_BY, {
  sortBy: 'publishedAt',
  sortOrder: 'desc',
}).extend({
  noticeType: NoticeTypeSchema.optional().meta({ description: '按公告类型筛选' }),
  unreadOnly: z.boolean().optional().meta({ description: '是否仅查询未读公告' }),
})
export type ListInboxNoticesInput = z.infer<typeof ListInboxNoticesInputSchema>

export const ListInboxNoticesOutputSchema = createOffsetPageSchema(InboxNoticeItemSchema)
export type ListInboxNoticesOutput = z.infer<typeof ListInboxNoticesOutputSchema>

export const InboxNoticeContentSchema = z.object({
  content: NonEmptyStringSchema.max(20_000).meta({ description: '公告正文' }),
})

export const InboxNoticeIdInputSchema = z.object({
  noticeId: UuidSchema.meta({ description: '公告 ID' }),
})

export const MarkNoticeReadOutputSchema = z.object({
  noticeId: UuidSchema.meta({ description: '公告 ID' }),
  readAt: IsoDateTimeSchema.meta({ description: '已读时间（UTC）' }),
})
export type MarkNoticeReadOutput = z.infer<typeof MarkNoticeReadOutputSchema>
