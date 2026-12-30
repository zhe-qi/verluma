import { and, asc, count, desc, eq, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { APPROVAL_INBOX_CHANNEL, INBOX_CHANNEL_KEY } from '#shared/inbox-channel'
import { buildVisibleNoticeWhere, type NoticeVisibilityContext } from '#shared/notice-visibility'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListInboxNoticesInput, type ListNotificationsInput } from '@verluma/contract'
import { noticeReads, notices, userNotifications, users } from '@verluma/db/schema'

function inboxChannelFilter(channel: 'default' | typeof APPROVAL_INBOX_CHANNEL = 'default') {
  const storedChannel = sql`${userNotifications.meta}->>${INBOX_CHANNEL_KEY}`
  return channel === APPROVAL_INBOX_CHANNEL
    ? sql`${storedChannel} = ${APPROVAL_INBOX_CHANNEL}`
    : sql`${storedChannel} is distinct from ${APPROVAL_INBOX_CHANNEL}`
}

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

function personalFilter(recipientId: string, input: ListNotificationsInput) {
  return and(
    inboxChannelFilter(),
    eq(userNotifications.recipientId, recipientId),
    input.unreadOnly === true ? isNull(userNotifications.readAt) : undefined,
    input.category ? eq(userNotifications.category, input.category) : undefined,
    keywordFilter(input.keyword, [userNotifications.title, userNotifications.content]),
  )
}

export const scrollNotificationsRepo = Effect.fnUntraced(function* (
  recipientId: string,
  input: ListNotificationsInput,
  after?: { time: string; id: string },
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(userNotifications)
      .where(
        and(
          personalFilter(recipientId, input),
          after &&
            sql`(${userNotifications.createdAt}, ${userNotifications.id}) < (${after.time}::timestamptz, ${after.id}::uuid)`,
        ),
      )
      .orderBy(desc(userNotifications.createdAt), desc(userNotifications.id))
      .limit(input.pageSize + 1),
  )
})

/** 仅查询当前接收人的个人站内信，条件严格隔离 `recipientId` */
export const listUserNotificationsRepo = Effect.fnUntraced(function* (
  recipientId: string,
  input: ListNotificationsInput,
) {
  const db = yield* DbService

  const whereClause = personalFilter(recipientId, input)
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
    db.use((d) => d.$count(userNotifications, whereClause)),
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

function noticeFilter(ctx: NoticeVisibilityContext, input: ListInboxNoticesInput) {
  return and(
    buildVisibleNoticeWhere(ctx),
    input.noticeType ? eq(notices.noticeType, input.noticeType) : undefined,
    input.unreadOnly === true ? isNull(noticeReads.noticeId) : undefined,
    keywordFilter(input.keyword, [notices.title, notices.content]),
  )
}

const inboxColumns = {
  id: notices.id,
  title: notices.title,
  noticeType: notices.noticeType,
  isPinned: notices.isPinned,
  publishedAt: notices.publishedAt,
  publisherName: users.name,
  readAt: noticeReads.readAt,
}

export const scrollNoticesRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  input: ListInboxNoticesInput,
  after?: { pinned: boolean; time: string | null; id: string },
) {
  const db = yield* DbService
  // 倒序时空时间排在最前，仅在游标时间为空时单独处理，常规路径保留复合索引比较。
  const boundary =
    after &&
    (after.time === null
      ? sql`(${notices.isPinned} < ${after.pinned}::boolean or
        (${notices.isPinned} = ${after.pinned}::boolean and
        (${notices.publishedAt} is not null or ${notices.id} < ${after.id}::uuid)))`
      : sql`(${notices.isPinned}, ${notices.publishedAt}, ${notices.id})
      < (${after.pinned}::boolean, ${after.time}::timestamptz, ${after.id}::uuid)`)
  return yield* db.use((d) =>
    d
      .select(inboxColumns)
      .from(notices)
      .leftJoin(
        noticeReads,
        and(eq(noticeReads.noticeId, notices.id), eq(noticeReads.userId, ctx.userId)),
      )
      .leftJoin(users, eq(notices.publisherId, users.id))
      .where(and(noticeFilter(ctx, input), boundary))
      .orderBy(desc(notices.isPinned), desc(notices.publishedAt), desc(notices.id))
      .limit(input.pageSize + 1),
  )
})

/** 分页查询当前用户可见的已发布公告，置顶优先并附带个人已读态 */
export const listVisibleNoticesRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  input: ListInboxNoticesInput,
) {
  const db = yield* DbService

  const whereClause = noticeFilter(ctx, input)
  const publishedOrder =
    input.sortOrder === 'asc' ? asc(notices.publishedAt) : desc(notices.publishedAt)

  const entries = yield* db.use((d) =>
    d
      .select({
        ...inboxColumns,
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
 * 以当前可见公告为插入来源，共享锁保证并发撤回先提交时会重新检查可见性。
 * 冲突或不可见均不会插入，回读已有回执时也必须核对受众。
 */
export const markNoticeReadRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  noticeId: string,
) {
  const db = yield* DbService
  const visible = and(eq(notices.id, noticeId), buildVisibleNoticeWhere(ctx))
  const now = yield* currentInstant

  const inserted = yield* db.use((d) =>
    d
      .insert(noticeReads)
      .select(
        d
          .select({
            noticeId: notices.id,
            userId: sql`${ctx.userId}::uuid`.as('user_id'),
            readAt: sql`${now.toString()}::timestamptz`.as('read_at'),
          })
          .from(notices)
          .where(visible)
          .for('share'),
      )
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
      .innerJoin(notices, eq(noticeReads.noticeId, notices.id))
      .where(and(visible, eq(noticeReads.userId, ctx.userId))),
  )
  const existing = existingRows[0]
  if (!existing) {
    return null
  }
  return { noticeId, readAt: existing.readAt }
})
