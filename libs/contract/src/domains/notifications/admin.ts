import { adminProcedure, contractRoute } from '#core/meta'

import {
  InboxNoticeContentSchema,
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
    .input(ListNotificationsInputSchema)
    .output(ListNotificationsOutputSchema),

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
    .input(ListInboxNoticesInputSchema)
    .output(ListInboxNoticesOutputSchema),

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
