import { and, asc, count, desc, eq, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { inboxChannelFilter } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { buildVisibleNoticeWhere, type NoticeVisibilityContext } from '#shared/notice-visibility'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListInboxNoticesInput, type ListNotificationsInput } from '@verluma/contract'
import { noticeReads, notices, userNotifications, users } from '@verluma/db/schema'

/** 两类未读数使用同一条语句的快照，各自按接收人或公告受众过滤。 */
export const getUnreadCountsRepo = Effect.fnUntraced(function* (ctx: NoticeVisibilityContext) {
  const db = yield* DbService

  const [counts] = yield* db.executeRows<{
    personalUnreadCount: string
    noticeUnreadCount: string
  }>(sql`
    select
      (select count(*) from ${userNotifications}
       where ${userNotifications.recipientId} = ${ctx.userId}
         and ${userNotifications.readAt} is null
         and ${inboxChannelFilter()}) as "personalUnreadCount",
      (select count(*) from ${notices}
       where ${buildVisibleNoticeWhere(ctx)}
         and not exists (
           select 1 from ${noticeReads}
           where ${noticeReads.noticeId} = ${notices.id} and ${noticeReads.userId} = ${ctx.userId}
         )) as "noticeUnreadCount"
  `)
  return {
    personalUnreadCount: Number(counts!.personalUnreadCount),
    noticeUnreadCount: Number(counts!.noticeUnreadCount),
  }
})

/** 仅查询当前接收人的个人站内信，条件严格隔离 `recipientId` */
export const listUserNotificationsRepo = Effect.fnUntraced(function* (
  recipientId: string,
  input: ListNotificationsInput,
) {
  const db = yield* DbService

  const whereClause = and(
    inboxChannelFilter(),
    eq(userNotifications.recipientId, recipientId),
    input.unreadOnly === true ? isNull(userNotifications.readAt) : undefined,
    input.category ? eq(userNotifications.category, input.category) : undefined,
    keywordFilter(input.keyword, [userNotifications.title, userNotifications.content]),
  )

  const order = input.sortOrder === 'desc' ? desc : asc

  const entries = yield* db.use((d) =>
    d
      .select({
        row: userNotifications,
        totalCount: windowTotalCountSql(),
      })
      .from(userNotifications)
      .where(whereClause)
      .orderBy(order(userNotifications.createdAt), order(userNotifications.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(userNotifications).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

/**
 * 幂等标记单条站内信已读：先条件原子更新，命中 0 行再回读区分「不存在 / 已读」。
 * 不存在或属于他人一律返回 `null`，已读则原样返回现有回执时间。
 */
export const markNotificationReadRepo = Effect.fnUntraced(function* (
  recipientId: string,
  id: string,
  channel?: 'approval',
) {
  const db = yield* DbService
  const now = yield* currentInstant

  const updated = yield* db.use((d) =>
    d
      .update(userNotifications)
      .set({ readAt: now })
      .where(
        and(
          inboxChannelFilter(channel),
          eq(userNotifications.id, id),
          eq(userNotifications.recipientId, recipientId),
          isNull(userNotifications.readAt),
        ),
      )
      .returning({ id: userNotifications.id, readAt: userNotifications.readAt }),
  )

  const updatedRow = updated[0]
  if (updatedRow && updatedRow.readAt !== null) {
    return { id: updatedRow.id, readAt: updatedRow.readAt }
  }

  const existingRows = yield* db.use((d) =>
    d
      .select({ id: userNotifications.id, readAt: userNotifications.readAt })
      .from(userNotifications)
      .where(
        and(
          inboxChannelFilter(channel),
          eq(userNotifications.id, id),
          eq(userNotifications.recipientId, recipientId),
        ),
      )
      .limit(1),
  )
  const existing = existingRows[0]
  if (!existing || existing.readAt === null) {
    return null
  }
  return { id: existing.id, readAt: existing.readAt }
})

/** 一键标记当前接收人全部未读站内信为已读，返回本次更新行数 */
export const markAllNotificationsReadRepo = Effect.fnUntraced(function* (recipientId: string) {
  const db = yield* DbService
  const now = yield* currentInstant

  const updated = yield* db.use((d) =>
    d
      .update(userNotifications)
      .set({ readAt: now })
      .where(
        and(
          inboxChannelFilter(),
          eq(userNotifications.recipientId, recipientId),
          isNull(userNotifications.readAt),
        ),
      ),
  )
  return updated.rowCount
})

/** 分页查询当前用户可见的已发布公告，置顶优先并附带个人已读态 */
export const listVisibleNoticesRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  input: ListInboxNoticesInput,
) {
  const db = yield* DbService

  const whereClause = and(
    buildVisibleNoticeWhere(ctx),
    input.noticeType ? eq(notices.noticeType, input.noticeType) : undefined,
    input.unreadOnly === true ? isNull(noticeReads.noticeId) : undefined,
    keywordFilter(input.keyword, [notices.title, notices.content]),
  )

  const publishedOrder =
    input.sortOrder === 'asc' ? asc(notices.publishedAt) : desc(notices.publishedAt)

  const entries = yield* db.use((d) =>
    d
      .select({
        id: notices.id,
        title: notices.title,
        noticeType: notices.noticeType,
        isPinned: notices.isPinned,
        publishedAt: notices.publishedAt,
        publisherName: users.name,
        readAt: noticeReads.readAt,
        totalCount: windowTotalCountSql(),
      })
      .from(notices)
      .leftJoin(
        noticeReads,
        and(eq(noticeReads.noticeId, notices.id), eq(noticeReads.userId, ctx.userId)),
      )
      .leftJoin(users, eq(notices.publisherId, users.id))
      .where(whereClause)
      .orderBy(desc(notices.isPinned), publishedOrder, desc(notices.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(
    entries.map((entry) => ({
      row: {
        id: entry.id,
        title: entry.title,
        noticeType: entry.noticeType,
        isPinned: entry.isPinned,
        publishedAt: entry.publishedAt,
        publisherName: entry.publisherName,
        readAt: entry.readAt,
      },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) =>
          d
            .select({ total: count() })
            .from(notices)
            .leftJoin(
              noticeReads,
              and(eq(noticeReads.noticeId, notices.id), eq(noticeReads.userId, ctx.userId)),
            )
            .where(whereClause),
        )
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const getVisibleNoticeContentRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  noticeId: string,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ content: notices.content })
      .from(notices)
      .where(and(eq(notices.id, noticeId), buildVisibleNoticeWhere(ctx)))
      .limit(1),
  )
  return row
})

/**
 * 幂等记录公告已读回执：先确认公告可见，再 `ON CONFLICT DO NOTHING` 插入；
 * 冲突命中时回读既有回执时间，不可见 / 草稿 / 已撤回 / 不存在一律返回 `null`。
 */
export const markNoticeReadRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  noticeId: string,
) {
  const db = yield* DbService

  const visibleRows = yield* db.use((d) =>
    d
      .select({ id: notices.id })
      .from(notices)
      .where(and(eq(notices.id, noticeId), buildVisibleNoticeWhere(ctx)))
      .limit(1),
  )
  if (!visibleRows[0]) {
    return null
  }

  const now = yield* currentInstant

  const inserted = yield* db.use((d) =>
    d
      .insert(noticeReads)
      .values({ noticeId, userId: ctx.userId, readAt: now })
      .onConflictDoNothing()
      .returning({ readAt: noticeReads.readAt }),
  )
  const insertedRow = inserted[0]
  if (insertedRow) {
    return { noticeId, readAt: insertedRow.readAt }
  }

  const existingRows = yield* db.use((d) =>
    d
      .select({ readAt: noticeReads.readAt })
      .from(noticeReads)
      .where(and(eq(noticeReads.noticeId, noticeId), eq(noticeReads.userId, ctx.userId)))
      .limit(1),
  )
  const existing = existingRows[0]
  if (!existing) {
    return null
  }
  return { noticeId, readAt: existing.readAt }
})
