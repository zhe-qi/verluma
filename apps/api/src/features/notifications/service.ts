import { Effect } from 'effect'
import { z } from 'zod'

import { APPROVAL_INBOX_CHANNEL } from '#shared/approval-bindings'
import {
  cachedJson,
  invalidateCacheKeys,
  readNoticeVersion,
  unreadSummaryCacheKey,
} from '#shared/cache'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  buildOffsetPage,
  buildCursorPage,
  decodeCursor,
  IsoDateTimeSchema,
  UnreadSummaryOutputSchema,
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
  getVisibleNoticeContentRepo,
  listUserNotificationsRepo,
  scrollNotificationsRepo,
  scrollNoticesRepo,
  listVisibleNoticesRepo,
  markAllNotificationsReadRepo,
  markNoticeReadRepo,
  markNotificationReadRepo,
} from './repo.ts'

const UNREAD_SUMMARY_CACHE_TTL_SECONDS = 30
const cachedUnreadSchema = z.object({ audience: z.string(), summary: UnreadSummaryOutputSchema })

export const getUnreadSummary = Effect.fn('notifications.unreadSummary')(function* () {
  const actor = yield* CurrentActor
  const ctx = extractNoticeVisibilityContext(actor)
  const load = getUnreadCountsRepo(ctx).pipe(
    Effect.map(({ personalUnreadCount, noticeUnreadCount }) =>
      buildUnreadSummary(personalUnreadCount, noticeUnreadCount),
    ),
  )
  const version = yield* readNoticeVersion
  if (version === null) {
    return yield* load
  }
  // 保留个人单键删除语义。版本和受众同时约束缓存命中与在途请求合并。
  const audience = JSON.stringify([version, ctx.departmentIds.toSorted(), ctx.roleIds.toSorted()])
  const cached = yield* cachedJson(
    unreadSummaryCacheKey(actor.id),
    cachedUnreadSchema.refine((entry) => entry.audience === audience),
    { ttlSeconds: UNREAD_SUMMARY_CACHE_TTL_SECONDS, variant: audience },
    load.pipe(Effect.map((summary) => ({ audience, summary }))),
  )
  return cached?.audience === audience ? cached.summary : yield* load
})

export const scrollMyNotifications = Effect.fn('notifications.scroll')(function* (
  input: ListNotificationsInput,
  cursor: string | null,
) {
  const actor = yield* CurrentActor
  let after
  if (cursor !== null) {
    const decoded = decodeCursor(cursor)
    const time = IsoDateTimeSchema.safeParse(decoded?.sortByVal)
    if (!decoded || !time.success) {
      return yield* appError('INVALID_CURSOR')
    }
    after = { id: decoded.id, time: time.data }
  }
  const rows = yield* scrollNotificationsRepo(actor.id, input, after)
  return buildCursorPage(rows.map(toUserNotification), input.pageSize, ({ id, createdAt }) => ({
    id,
    sortByVal: createdAt,
  }))
})

export const scrollMyNotices = Effect.fn('notifications.scrollNotices')(function* (
  input: ListInboxNoticesInput,
  cursor: string | null,
) {
  const actor = yield* CurrentActor
  let after
  if (cursor !== null) {
    const decoded = decodeCursor(cursor)
    const value = decoded?.sortByVal
    if (
      !decoded ||
      typeof value !== 'string' ||
      !(value.startsWith('1:') || value.startsWith('0:'))
    ) {
      return yield* appError('INVALID_CURSOR')
    }
    const time = IsoDateTimeSchema.nullable().safeParse(value.slice(2) || null)
    if (!time.success) {
      return yield* appError('INVALID_CURSOR')
    }
    after = { id: decoded.id, pinned: value.startsWith('1:'), time: time.data }
  }
  const rows = yield* scrollNoticesRepo(extractNoticeVisibilityContext(actor), input, after)
  return buildCursorPage(
    rows.map(toInboxNoticeItem),
    input.pageSize,
    ({ id, isPinned, publishedAt }) => ({
      id,
      sortByVal: (isPinned ? '1:' : '0:') + (publishedAt ?? ''),
    }),
  )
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

export const markMyNotificationRead = Effect.fn('notifications.markRead')(function* (
  id: string,
  channel?: typeof APPROVAL_INBOX_CHANNEL,
) {
  const actor = yield* CurrentActor
  const result = yield* markNotificationReadRepo(actor.id, id, channel)
  if (!result) {
    return yield* appError('NOT_FOUND', {
      resource: channel === APPROVAL_INBOX_CHANNEL ? '审批通知' : '站内信',
    })
  }
  if (channel !== APPROVAL_INBOX_CHANNEL) {
    yield* invalidateCacheKeys(unreadSummaryCacheKey(actor.id))
  }
  return { id: result.id, readAt: result.readAt.toString() }
})

export const markAllMyNotificationsRead = Effect.fn('notifications.markAllRead')(function* () {
  const actor = yield* CurrentActor
  const updatedCount = yield* markAllNotificationsReadRepo(actor.id)
  if (updatedCount > 0) {
    yield* invalidateCacheKeys(unreadSummaryCacheKey(actor.id))
  }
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

export const getMyVisibleNotice = Effect.fn('notifications.getNotice')(function* (
  noticeId: string,
) {
  const actor = yield* CurrentActor
  const row = yield* getVisibleNoticeContentRepo(extractNoticeVisibilityContext(actor), noticeId)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '系统公告' })
  }
  return row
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
  yield* invalidateCacheKeys(unreadSummaryCacheKey(actor.id))
  return { noticeId: result.noticeId, readAt: result.readAt.toString() }
})
