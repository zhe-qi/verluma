import { Effect } from 'effect'

import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  buildOffsetPage,
  type ListInboxNoticesInput,
  type ListNotificationsInput,
} from '@verluma/contract'

import {
  buildUnreadSummary,
  extractNoticeVisibilityContext,
  toInboxNoticeItem,
  toUserNotification,
} from './logic.ts'
import {
  getUnreadCountsRepo,
  listUserNotificationsRepo,
  listVisibleNoticesRepo,
  markAllNotificationsReadRepo,
  markNoticeReadRepo,
  markNotificationReadRepo,
} from './repo.ts'

export const getUnreadSummary = Effect.fn('notifications.unreadSummary')(function* () {
  const actor = yield* CurrentActor
  const ctx = extractNoticeVisibilityContext(actor)
  const { personalUnreadCount, noticeUnreadCount } = yield* getUnreadCountsRepo(ctx)
  return buildUnreadSummary(personalUnreadCount, noticeUnreadCount)
})

export const listMyNotifications = Effect.fn('notifications.list')(function* (
  input: ListNotificationsInput,
) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listUserNotificationsRepo(actor.id, input)
  return buildOffsetPage({
    items: rows.map(toUserNotification),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const markMyNotificationRead = Effect.fn('notifications.markRead')(function* (id: string) {
  const actor = yield* CurrentActor
  const result = yield* markNotificationReadRepo(actor.id, id)
  if (!result) {
    return yield* appError('NOT_FOUND', { resource: '站内信' })
  }
  return { id: result.id, readAt: result.readAt.toString() }
})

export const markAllMyNotificationsRead = Effect.fn('notifications.markAllRead')(function* () {
  const actor = yield* CurrentActor
  const updatedCount = yield* markAllNotificationsReadRepo(actor.id)
  return { updatedCount }
})

export const listMyVisibleNotices = Effect.fn('notifications.listNotices')(function* (
  input: ListInboxNoticesInput,
) {
  const actor = yield* CurrentActor
  const ctx = extractNoticeVisibilityContext(actor)
  const { rows, total } = yield* listVisibleNoticesRepo(ctx, input)
  return buildOffsetPage({
    items: rows.map(toInboxNoticeItem),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const markMyNoticeRead = Effect.fn('notifications.markNoticeRead')(function* (
  noticeId: string,
) {
  const actor = yield* CurrentActor
  const ctx = extractNoticeVisibilityContext(actor)
  const result = yield* markNoticeReadRepo(ctx, noticeId)
  if (!result) {
    return yield* appError('NOT_FOUND', { resource: '系统公告' })
  }
  return { noticeId: result.noticeId, readAt: result.readAt.toString() }
})
