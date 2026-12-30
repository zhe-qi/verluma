import { z } from 'zod'

import { adminProcedure, contractRoute } from '#core/meta'
import { createCursorPageSchema, MAX_CURSOR_LENGTH } from '#core/pagination'

import {
  InboxNoticeContentSchema,
  InboxNoticeItemSchema,
  UserNotificationSchema,
  InboxNoticeIdInputSchema,
  ListInboxNoticesInputSchema,
  ListInboxNoticesOutputSchema,
  ListNotificationsInputSchema,
  ListNotificationsOutputSchema,
  MarkAllNotificationsReadOutputSchema,
  MarkNoticeReadOutputSchema,
  MarkNotificationReadOutputSchema,
  NotificationIdInputSchema,
  UnreadSummaryOutputSchema,
} from './schema.ts'

// 兼容已有页码调用。滚动加载显式传 null 开始，后续只传上一页返回的游标。
const cursor = z.string().min(1).max(MAX_CURSOR_LENGTH).nullable().optional().meta({
  description: '倒序滚动时首批传 null，后续传 nextCursor，不返回总数。省略时使用页码分页。',
})
export const contract = {
  unreadSummary: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/notifications/unread-summary',
        summary: '获取当前登录用户的未读站内信与未读公告汇总计数',
        tags: ['站内信中心'],
      }),
    )
    .output(UnreadSummaryOutputSchema),

  list: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/notifications',
        summary: '分页查询当前登录用户的个人站内信列表',
        tags: ['站内信中心'],
      }),
    )
    .input(
      ListNotificationsInputSchema.extend({ cursor }).refine(
        (input) => input.cursor === undefined || (input.page === 1 && input.sortOrder === 'desc'),
        '游标仅适用于倒序滚动，不可同时指定其他页码',
      ),
    )
    .output(ListNotificationsOutputSchema.or(createCursorPageSchema(UserNotificationSchema))),

  markRead: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/notifications/{id}/read',
        summary: '幂等标记当前用户的单条个人站内信为已读',
        tags: ['站内信中心'],
      }),
    )
    .input(NotificationIdInputSchema)
    .output(MarkNotificationReadOutputSchema),

  markAllRead: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/notifications/read-all',
        summary: '一键将当前用户的全部未读个人站内信标记为已读',
        tags: ['站内信中心'],
      }),
    )
    .output(MarkAllNotificationsReadOutputSchema),

  listNotices: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/notifications/notices',
        summary: '分页查询当前登录用户可见的已发布系统公告（置顶优先并附带个人已读态）',
        tags: ['站内信中心'],
      }),
    )
    .input(
      ListInboxNoticesInputSchema.extend({ cursor }).refine(
        (input) => input.cursor === undefined || (input.page === 1 && input.sortOrder === 'desc'),
        '游标仅适用于倒序滚动，不可同时指定其他页码',
      ),
    )
    .output(ListInboxNoticesOutputSchema.or(createCursorPageSchema(InboxNoticeItemSchema))),

  getNotice: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/notifications/notices/{noticeId}',
        summary: '读取当前登录用户可见的已发布公告正文',
        tags: ['站内信中心'],
      }),
    )
    .input(InboxNoticeIdInputSchema)
    .output(InboxNoticeContentSchema),

  markNoticeRead: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/notifications/notices/{noticeId}/read',
        summary: '幂等记录当前用户对可见已发布公告的已读回执',
        tags: ['站内信中心'],
      }),
    )
    .input(InboxNoticeIdInputSchema)
    .output(MarkNoticeReadOutputSchema),
}
