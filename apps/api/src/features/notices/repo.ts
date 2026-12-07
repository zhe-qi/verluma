import { and, asc, count, desc, eq, getColumns, inArray, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import {
  activeNoticeRecipientWhere,
  buildVisibleNoticeWhere,
  type NoticeVisibilityContext,
} from '#shared/notice-visibility'
import { outcome } from '#shared/outcome'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import {
  NoticeStatusSchema,
  pickProvidedPatch,
  type CreateNoticeInput,
  type ListNoticesInput,
  type NoticeTargetScope,
  type UpdateNoticeInput,
} from '@verluma/contract'
import { departments, noticeReads, notices, roles, userRoles, users } from '@verluma/db/schema'

import { NOTICE_TRANSITIONS, type NoticeRow } from './logic.ts'

const NOTICE_PUBLISH_SOURCES = NoticeStatusSchema.options.filter((status) =>
  NOTICE_TRANSITIONS[status].includes('published'),
)
const NOTICE_REVOKE_SOURCES = NoticeStatusSchema.options.filter((status) =>
  NOTICE_TRANSITIONS[status].includes('revoked'),
)

/** 归一化后的定向受众 ID（已去重，且与 `targetScope` 互斥一致）。 */
export interface NormalizedNoticeTargets {
  readonly targetDepartmentIds: readonly string[]
  readonly targetRoleIds: readonly string[]
}

const NOTICE_SORT_COLUMNS = {
  createdAt: notices.createdAt,
  updatedAt: notices.updatedAt,
  publishedAt: notices.publishedAt,
  title: notices.title,
} as const

/** 批量装载当前页公告的已读人数，按公告 ID 归集。 */
const loadReadCountsRepo = Effect.fnUntraced(function* (noticeIds: readonly string[]) {
  const db = yield* DbService
  const readCounts = new Map<string, number>()
  if (noticeIds.length === 0) {
    return readCounts
  }
  const rows = yield* db.use((d) =>
    d
      .select({ noticeId: noticeReads.noticeId, total: count() })
      .from(noticeReads)
      .where(inArray(noticeReads.noticeId, [...noticeIds]))
      .groupBy(noticeReads.noticeId),
  )
  for (const row of rows) {
    readCounts.set(row.noticeId, Number(row.total))
  }
  return readCounts
})

/** 单条未删公告装配读模型（含发布人姓名与已读人数），不存在返回 `null`。 */
const loadNoticeEntryRepo = Effect.fnUntraced(function* (id: string, lock = false) {
  const db = yield* DbService
  const rows = yield* db.use((d) => {
    const query = d
      .select({ row: notices, publisherName: users.name })
      .from(notices)
      .leftJoin(users, eq(users.id, notices.publisherId))
      .where(and(eq(notices.id, id), isNull(notices.deletedAt)))
      .limit(1)
    return lock ? query.for('update', { of: notices }) : query
  })
  const found = rows[0]
  if (!found) {
    return null
  }
  const readCounts = yield* loadReadCountsRepo([id])
  const entry: NoticeRow = {
    ...found.row,
    publisherName: found.publisherName ?? null,
    readCount: readCounts.get(id) ?? 0,
  }
  return entry
})

export const listNoticesRepo = Effect.fnUntraced(function* (input: ListNoticesInput) {
  const db = yield* DbService

  const whereClause = and(
    isNull(notices.deletedAt),
    input.noticeType ? eq(notices.noticeType, input.noticeType) : undefined,
    input.status ? eq(notices.status, input.status) : undefined,
    keywordFilter(input.keyword, [notices.title, notices.content]),
  )
  const orderCol = NOTICE_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: notices,
        publisherName: users.name,
        totalCount: windowTotalCountSql(),
      })
      .from(notices)
      .leftJoin(users, eq(users.id, notices.publisherId))
      .where(whereClause)
      .orderBy(orderExpr, asc(notices.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  const { rows, total } = yield* resolveWindowPage(
    entries.map((entry) => ({
      row: { ...entry.row, publisherName: entry.publisherName ?? null },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) => d.select({ total: count() }).from(notices).where(whereClause))
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )

  const readCounts = yield* loadReadCountsRepo(rows.map((row) => row.id))
  return {
    rows: rows.map((row) => ({ ...row, readCount: readCounts.get(row.id) ?? 0 })),
    total,
  }
})

export const findNoticeByIdRepo = loadNoticeEntryRepo

/** 状态变更后直接投影关联字段，读取与写入共享同一条语句的快照。 */
function publisherNameSql(d: DrizzleDb) {
  const publisher = d
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, notices.publisherId))
  return sql<string | null>`(${publisher})`
}

function noticeReturning(d: DrizzleDb) {
  const reads = d
    .select({ total: count() })
    .from(noticeReads)
    .where(eq(noticeReads.noticeId, notices.id))
  return {
    ...getColumns(notices),
    publisherName: publisherNameSql(d),
    readCount: sql`(${reads})`.mapWith(Number),
  }
}

/** 校验引用的角色均存在、未软删除且处于启用态，返回命中的有效角色行。 */
export const findActiveDepartmentsByIdsRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: departments.id })
      .from(departments)
      .where(
        and(
          inArray(departments.id, [...ids]),
          isNull(departments.deletedAt),
          eq(departments.status, 'active'),
        ),
      )
      .for('share'),
  )
})

export const findActiveRolesByIdsRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: roles.id })
      .from(roles)
      .where(and(inArray(roles.id, [...ids]), isNull(roles.deletedAt), eq(roles.status, 'active')))
      .for('share'),
  )
})

/** 由外层 `service.ts` 统一持有事务边界；`publishNow` 为真时直接落为已发布。 */
export const createNoticeRepo = Effect.fnUntraced(function* (
  input: CreateNoticeInput,
  normalizedTargets: NormalizedNoticeTargets,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const publishNow = input.publishNow
  const inserted = yield* db.use((d) =>
    d
      .insert(notices)
      .values({
        title: input.title,
        content: input.content,
        noticeType: input.noticeType,
        status: publishNow ? 'published' : 'draft',
        targetScope: input.targetScope,
        targetDepartmentIds: [...normalizedTargets.targetDepartmentIds],
        targetRoleIds: [...normalizedTargets.targetRoleIds],
        isPinned: input.isPinned,
        publishedAt: publishNow ? now : null,
        publisherId: publishNow ? actorId : null,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning({
        ...getColumns(notices),
        publisherName: publishNow ? publisherNameSql(d) : sql<null>`null`,
      }),
  )
  const created = yield* requireReturningRow(inserted, '系统公告')
  // 新公告尚未提交，其他事务无法为它写入回执。
  return { ...created, readCount: 0 }
})

/** 调用者已锁定并验证草稿，写入仍携带状态条件。 */
export const updateNoticeDraftRepo = Effect.fnUntraced(function* (
  input: UpdateNoticeInput,
  normalizedTargets: NormalizedNoticeTargets | undefined,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const scalarPatch = pickProvidedPatch(
    {
      title: input.title,
      content: input.content,
      noticeType: input.noticeType,
      targetScope: input.targetScope,
      isPinned: input.isPinned,
    },
    ['title', 'content', 'noticeType', 'targetScope', 'isPinned'] as const,
  )

  const updated = yield* db.use((d) =>
    d
      .update(notices)
      .set({
        ...scalarPatch,
        targetDepartmentIds: normalizedTargets && [...normalizedTargets.targetDepartmentIds],
        targetRoleIds: normalizedTargets && [...normalizedTargets.targetRoleIds],
        updatedBy: actorId,
        updatedAt: now,
      })
      .where(and(eq(notices.id, input.id), isNull(notices.deletedAt), eq(notices.status, 'draft')))
      .returning(),
  )
  return yield* requireReturningRow(updated, '公告草稿')
})

/** 条件原子发布：仅 `draft` 可跃迁为 `published`，命中 0 行时区分不存在与冲突。 */
export const publishNoticeAtomicRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const updated = yield* db.use((d) =>
    d
      .update(notices)
      .set({
        status: 'published',
        publishedAt: now,
        publisherId: actorId,
        updatedBy: actorId,
        updatedAt: now,
      })
      .where(
        and(
          eq(notices.id, id),
          isNull(notices.deletedAt),
          inArray(notices.status, NOTICE_PUBLISH_SOURCES),
        ),
      )
      .returning(noticeReturning(d)),
  )

  const row = updated[0]
  if (!row) {
    const [existing] = yield* db.use((d) =>
      d
        .select({ status: notices.status })
        .from(notices)
        .where(and(eq(notices.id, id), isNull(notices.deletedAt)))
        .limit(1),
    )
    if (!existing) {
      return outcome('missing')
    }
    return { ...outcome('conflict'), currentStatus: existing.status }
  }

  return { ...outcome('published'), row }
})

/** 条件原子撤回：仅 `published` 可跃迁为 `revoked`，命中 0 行时区分不存在与冲突。 */
export const revokeNoticeAtomicRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const updated = yield* db.use((d) =>
    d
      .update(notices)
      .set({
        status: 'revoked',
        revokedAt: now,
        updatedBy: actorId,
        updatedAt: now,
      })
      .where(
        and(
          eq(notices.id, id),
          isNull(notices.deletedAt),
          inArray(notices.status, NOTICE_REVOKE_SOURCES),
        ),
      )
      .returning(noticeReturning(d)),
  )

  const row = updated[0]
  if (!row) {
    const [existing] = yield* db.use((d) =>
      d
        .select({ status: notices.status })
        .from(notices)
        .where(and(eq(notices.id, id), isNull(notices.deletedAt)))
        .limit(1),
    )
    if (!existing) {
      return outcome('missing')
    }
    return { ...outcome('conflict'), currentStatus: existing.status }
  }

  return { ...outcome('revoked'), row }
})

/** 条件原子软删除：仅 `draft | revoked` 可删，命中 0 行时区分不存在与已发布拦截。 */
export const softDeleteNoticeAtomicRepo = Effect.fnUntraced(function* (
  id: string,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(notices)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(
        and(
          eq(notices.id, id),
          isNull(notices.deletedAt),
          inArray(notices.status, ['draft', 'revoked']),
        ),
      )
      .returning({ id: notices.id }),
  )

  if (rows[0]) {
    return outcome('deleted')
  }

  const [existing] = yield* db.use((d) =>
    d
      .select({ status: notices.status })
      .from(notices)
      .where(and(eq(notices.id, id), isNull(notices.deletedAt)))
      .limit(1),
  )
  if (!existing) {
    return outcome('missing')
  }
  return match(existing.status)
    .with('published', () => outcome('published'))
    .with('draft', 'revoked', () => outcome('missing'))
    .exhaustive()
})

/** 读扩散：按受众范围解析实际可见用户 ID 集合（去重），供发布后精准 SSE 推送。 */
export const findNoticeTargetUserIdsRepo = Effect.fnUntraced(function* (
  targetScope: NoticeTargetScope,
  targetDepartmentIds: readonly string[],
  targetRoleIds: readonly string[],
  onlineUserIds: readonly string[],
) {
  if (onlineUserIds.length === 0) {
    return []
  }
  const db = yield* DbService
  const online = and(inArray(users.id, [...onlineUserIds]), activeNoticeRecipientWhere)
  return yield* match(targetScope)
    .with('all', () =>
      db
        .use((d) => d.select({ id: users.id }).from(users).where(online))
        .pipe(Effect.map((rows) => rows.map((row) => row.id))),
    )
    .with('departments', () => {
      if (targetDepartmentIds.length === 0) {
        return Effect.succeed([] as string[])
      }
      return db
        .use((d) =>
          d
            .select({ id: users.id })
            .from(users)
            .where(and(online, inArray(users.departmentId, [...targetDepartmentIds]))),
        )
        .pipe(Effect.map((rows) => [...new Set(rows.map((row) => row.id))]))
    })
    .with('roles', () => {
      if (targetRoleIds.length === 0) {
        return Effect.succeed([] as string[])
      }
      return db
        .use((d) =>
          d
            .select({ id: users.id })
            .from(userRoles)
            .innerJoin(roles, eq(userRoles.roleId, roles.id))
            .innerJoin(users, eq(userRoles.userId, users.id))
            .where(
              and(
                online,
                inArray(roles.id, [...targetRoleIds]),
                isNull(roles.deletedAt),
                eq(roles.status, 'active'),
              ),
            ),
        )
        .pipe(Effect.map((rows) => [...new Set(rows.map((row) => row.id))]))
    })
    .exhaustive()
})

/** 拉取最新已发布公告（按发布时间倒序），用于最近动态合并（严格 LIMIT）。 */
export const listRecentPublishedNoticesRepo = Effect.fnUntraced(function* (
  ctx: NoticeVisibilityContext,
  limit: number,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        id: notices.id,
        title: notices.title,
        noticeType: notices.noticeType,
        publishedAt: notices.publishedAt,
        createdAt: notices.createdAt,
      })
      .from(notices)
      .where(buildVisibleNoticeWhere(ctx))
      .orderBy(desc(sql`coalesce(${notices.publishedAt}, ${notices.createdAt})`), notices.id)
      .limit(limit),
  )
})

/** 以公告与当前启用用户的组合为统计单位；全员公告复用用户总数。 */
export const getNoticeReachStatsRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const [row] = yield* db.executeRows<{
    publishedCount: string
    expectedReads: string
    actualReads: string
  }>(sql`
    with published as (
      select ${notices.id}, ${notices.targetScope}, ${notices.targetDepartmentIds}, ${notices.targetRoleIds}
      from ${notices}
      where ${notices.status} = 'published' and ${notices.deletedAt} is null
    ), targeted as (
      select p.id as notice_id, ${users.id} as user_id
      from published p
      join ${users} on ${users.departmentId} = any(p.target_department_ids)
      where p.target_scope = 'departments' and ${activeNoticeRecipientWhere}
      union all
      select distinct p.id, ${users.id}
      from published p
      join ${roles} on ${roles.id} = any(p.target_role_ids)
      join ${userRoles} on ${userRoles.roleId} = ${roles.id}
      join ${users} on ${users.id} = ${userRoles.userId}
      where p.target_scope = 'roles' and ${roles.status} = 'active'
        and ${roles.deletedAt} is null and ${activeNoticeRecipientWhere}
    ), targeted_counts as (
      select count(*) as expected, count(${noticeReads.userId}) as actual
      from targeted t
      left join ${noticeReads} on ${noticeReads.noticeId} = t.notice_id and ${noticeReads.userId} = t.user_id
    )
    select (select count(*) from published) as "publishedCount",
      (select count(*) from published where target_scope = 'all')
        * (select count(*) from ${users} where ${activeNoticeRecipientWhere}) + expected as "expectedReads",
      (select count(*) from ${noticeReads}
        join published p on p.id = ${noticeReads.noticeId}
        join ${users} on ${users.id} = ${noticeReads.userId}
        where p.target_scope = 'all' and ${activeNoticeRecipientWhere}) + actual as "actualReads"
    from targeted_counts
  `)
  return {
    publishedCount: Number(row!.publishedCount),
    expectedReads: Number(row!.expectedReads),
    actualReads: Number(row!.actualReads),
  }
})
