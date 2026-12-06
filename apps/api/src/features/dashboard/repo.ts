import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
  sql,
} from 'drizzle-orm'
import { type AnyPgColumn, unionAll } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService } from '#infra/db.layer'
import { buildVisibleNoticeWhere, type NoticeVisibilityContext } from '#shared/notice-visibility'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { type DashboardClientChannelKey } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import {
  auditLogs,
  departments,
  roles,
  userRoles,
  exportJobs,
  importJobs,
  loginLogs,
  noticeReads,
  notices,
  sessions,
  users,
  webhookEvents,
} from '@verluma/db/schema'

import {
  DESKTOP_KEYWORDS,
  MOBILE_KEYWORDS,
  MODULE_TOP_LIMIT,
  OPEN_API_KEYWORDS,
  type AiOrgMetric,
  type ActiveUserBucketCountRow,
  type AsyncTaskBucketStatRow,
  type AsyncTaskSource,
  type AuditBucketCountRow,
  type AuditModuleCountRow,
  type ClientChannelCountRow,
  type DashboardWindow,
  type LoginBucketStatRow,
  type NoticeReachSnapshot,
  type UserCountSnapshot,
} from './logic.ts'

function auditScopeSql(scope: DataScopePlan) {
  return toScopeSql(scope, {
    departmentIdCol: auditLogs.departmentId,
    ownerIdCol: auditLogs.actorId,
  })
}

function loginScopeSql(scope: DataScopePlan) {
  return toScopeSql(scope, {
    departmentIdCol: loginLogs.departmentId,
    ownerIdCol: loginLogs.userId,
  })
}

function userScopeSql(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { departmentIdCol: users.departmentId, ownerIdCol: users.id }),
  )
}

/**
 * 将 `timestamptz` 列投影为本期时间桶下标（`0 .. bucketCount - 1`）。
 * 使用 PostgreSQL `numeric` 精确计算相对毫秒差并夹取首尾桶，确保与逻辑层 `bucketIndexAt` 完全等价。
 */
function currentBucketIndexSql(col: AnyPgColumn, window: DashboardWindow) {
  const currentStartIso = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs).toString()
  const bucketMsParam = String(window.bucketMs)
  return sql<number>`least(
    ${window.bucketCount - 1},
    greatest(
      0,
      floor(extract(epoch from (${col} - ${currentStartIso}::timestamptz)) * 1000 / ${bucketMsParam}::numeric)
    )
  )::int`
}

/**
 * 将 `timestamptz` 列投影为双周期桶下标：
 * - 落入上期 `[previousStart, currentStart)` 时返回 `-1`；
 * - 落入本期 `[currentStart, end)` 时返回 `0 .. bucketCount - 1`。
 */
function windowBucketIndexSql(col: AnyPgColumn, window: DashboardWindow) {
  const currentStartIso = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs).toString()
  return sql<number>`(case
    when ${col} < ${currentStartIso}::timestamptz then -1
    else ${currentBucketIndexSql(col, window)}
  end)::int`
}

/** 按关键词元组生成不区分大小写的 SQL `position(...) > 0` 析取表达式，确保与 `classifyLoginChannel` 同源。 */
function buildKeywordMatchSql(col: AnyPgColumn, keywords: readonly string[]) {
  return sql.join(
    keywords.map((keyword) => sql`position(${keyword} in lower(${col})) > 0`),
    sql` or `,
  )
}

/** 在 SQL 侧按桶（`-1` 上期 / `0..N-1` 本期）聚合审计日志操作量。 */
export const getAuditBucketCountsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = auditScopeSql(scope)
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const bucketExpr = windowBucketIndexSql(auditLogs.createdAt, window)
  const rows = yield* db.use((d) =>
    d
      .select({
        bucketIndex: bucketExpr,
        count: sql<number>`count(*)::int`,
      })
      .from(auditLogs)
      .where(
        and(scopeFilter, gte(auditLogs.createdAt, previousStart), lt(auditLogs.createdAt, end)),
      )
      .groupBy(sql.raw('1')),
  )
  return rows.map((row): AuditBucketCountRow => ({
    bucketIndex: Number(row.bucketIndex),
    count: Number(row.count),
  }))
})

/** 在 SQL 侧按资源模块聚合本期操作 Top 5（按次数降序、资源键升序稳定截断）。 */
export const getAuditTopModulesRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = auditScopeSql(scope)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const countExpr = sql<number>`count(*)::int`
  const rows = yield* db.use((d) =>
    d
      .select({
        resourceType: auditLogs.resourceType,
        count: countExpr,
      })
      .from(auditLogs)
      .where(and(scopeFilter, gte(auditLogs.createdAt, currentStart), lt(auditLogs.createdAt, end)))
      .groupBy(auditLogs.resourceType)
      .orderBy(desc(countExpr), auditLogs.resourceType)
      .limit(MODULE_TOP_LIMIT),
  )
  return rows.map((row): AuditModuleCountRow => ({
    resourceType: row.resourceType,
    count: Number(row.count),
  }))
})

/** 拉取最新审计日志，用于最近动态合并（与统计窗口无关，严格 LIMIT）。 */
export const listRecentAuditRowsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  limit: number,
) {
  const db = yield* DbService
  const scopeFilter = auditScopeSql(scope)
  return yield* db.use((d) =>
    d
      .select({
        id: auditLogs.id,
        actorId: auditLogs.actorId,
        actorName: auditLogs.actorName,
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
        occurredAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .where(scopeFilter)
      .orderBy(desc(auditLogs.createdAt), auditLogs.id)
      .limit(limit),
  )
})

/** 在 SQL 侧按桶（`-1` 上期 / `0..N-1` 本期）聚合登录总量、尝试数与成功数。 */
export const getLoginBucketStatsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const bucketExpr = windowBucketIndexSql(loginLogs.createdAt, window)
  const rows = yield* db.use((d) =>
    d
      .select({
        bucketIndex: bucketExpr,
        totalCount: sql<number>`count(*)::int`,
        attemptCount: sql<number>`(count(*) filter (where ${loginLogs.eventType} in ('login_success', 'login_failed')))::int`,
        successCount: sql<number>`(count(*) filter (where ${loginLogs.eventType} in ('login_success', 'login_failed') and ${loginLogs.status} = 'success'))::int`,
      })
      .from(loginLogs)
      .where(
        and(scopeFilter, gte(loginLogs.createdAt, previousStart), lt(loginLogs.createdAt, end)),
      )
      .groupBy(sql.raw('1')),
  )
  return rows.map((row): LoginBucketStatRow => ({
    bucketIndex: Number(row.bucketIndex),
    totalCount: Number(row.totalCount),
    attemptCount: Number(row.attemptCount),
    successCount: Number(row.successCount),
  }))
})

/** 在 SQL 侧按 `userAgent` 关键词优先级分类并聚合本期终端分布（最多返回 4 行）。 */
export const getLoginClientDistributionRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const channelExpr = sql<DashboardClientChannelKey>`(case
    when ${loginLogs.userAgent} is null then 'other'
    when ${buildKeywordMatchSql(loginLogs.userAgent, OPEN_API_KEYWORDS)} then 'open_api'
    when ${buildKeywordMatchSql(loginLogs.userAgent, MOBILE_KEYWORDS)} then 'mobile'
    when ${buildKeywordMatchSql(loginLogs.userAgent, DESKTOP_KEYWORDS)} then 'desktop_web'
    else 'other'
  end)`
  const rows = yield* db.use((d) =>
    d
      .select({
        channel: channelExpr,
        count: sql<number>`count(*)::int`,
      })
      .from(loginLogs)
      .where(and(scopeFilter, gte(loginLogs.createdAt, currentStart), lt(loginLogs.createdAt, end)))
      .groupBy(sql.raw('1')),
  )
  return rows.map((row): ClientChannelCountRow => ({
    channel: row.channel,
    count: Number(row.count),
  }))
})

/** 拉取最新失败登录日志，用于最近动态合并（与统计窗口无关，严格 LIMIT）。 */
export const listRecentFailedLoginRowsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  limit: number,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  return yield* db.use((d) =>
    d
      .select({
        id: loginLogs.id,
        userId: loginLogs.userId,
        username: loginLogs.username,
        userName: loginLogs.userName,
        eventType: loginLogs.eventType,
        status: loginLogs.status,
        failureReason: loginLogs.failureReason,
        ipAddress: loginLogs.ipAddress,
        userAgent: loginLogs.userAgent,
        occurredAt: loginLogs.createdAt,
      })
      .from(loginLogs)
      .where(and(scopeFilter, eq(loginLogs.eventType, 'login_failed')))
      .orderBy(desc(loginLogs.createdAt), loginLogs.id)
      .limit(limit),
  )
})

/**
 * 在 SQL 侧跨 `login_logs` 与 `session` 两表做 `UNION` 去重，统计本期与上期活跃用户数。
 * 登录按事件部门、会话按用户当前部门应用同一数据范围，会话仅纳入未软删用户。
 */
export const getActiveUserCountsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs)
  const nowInstant = Temporal.Instant.fromEpochMilliseconds(window.nowMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)
  const sessionScopeFilter = userScopeSql(scope)

  const currentLoginWhere = and(
    scopeFilter,
    gte(loginLogs.createdAt, currentStart),
    lt(loginLogs.createdAt, end),
    isNotNull(loginLogs.userId),
    eq(loginLogs.eventType, 'login_success'),
    eq(loginLogs.status, 'success'),
  )
  const previousLoginWhere = and(
    scopeFilter,
    gte(loginLogs.createdAt, previousStart),
    lt(loginLogs.createdAt, currentStart),
    isNotNull(loginLogs.userId),
    eq(loginLogs.eventType, 'login_success'),
    eq(loginLogs.status, 'success'),
  )
  const currentSessionWhere = and(
    sessionScopeFilter,
    gt(sessions.expiresAt, instantToDate(nowInstant)),
    lt(sessions.createdAt, instantToDate(end)),
  )
  const previousSessionWhere = and(
    sessionScopeFilter,
    lt(sessions.createdAt, instantToDate(currentStart)),
    gt(sessions.expiresAt, instantToDate(previousStart)),
  )

  const rows = yield* db.executeRows<{
    currentActiveUsers: number
    previousActiveUsers: number
  }>(sql`
    select
      (
        select count(*)::int
        from (
          select ${loginLogs.userId} as user_id
          from ${loginLogs}
          where ${currentLoginWhere}
          union
          select ${sessions.userId} as user_id
          from ${sessions}
          inner join ${users} on ${eq(sessions.userId, users.id)}
          where ${currentSessionWhere}
        ) current_active_users
      ) as "currentActiveUsers",
      (
        select count(*)::int
        from (
          select ${loginLogs.userId} as user_id
          from ${loginLogs}
          where ${previousLoginWhere}
          union
          select ${sessions.userId} as user_id
          from ${sessions}
          inner join ${users} on ${eq(sessions.userId, users.id)}
          where ${previousSessionWhere}
        ) previous_active_users
      ) as "previousActiveUsers"
  `)
  const row = rows[0]
  return {
    currentActiveUsers: Number(row?.currentActiveUsers ?? 0),
    previousActiveUsers: Number(row?.previousActiveUsers ?? 0),
  }
})

/** 在 SQL 侧按本期时间桶统计去重活跃用户数（当期登录用户 ∪ 当期新建会话用户）。 */
export const getActiveUserBucketCountsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)

  const loginBucketExpr = currentBucketIndexSql(loginLogs.createdAt, window)
  const sessionBucketExpr = currentBucketIndexSql(sessions.createdAt, window)

  const loginWhere = and(
    scopeFilter,
    gte(loginLogs.createdAt, currentStart),
    lt(loginLogs.createdAt, end),
    isNotNull(loginLogs.userId),
    eq(loginLogs.eventType, 'login_success'),
    eq(loginLogs.status, 'success'),
  )
  const sessionWhere = and(
    userScopeSql(scope),
    gt(sessions.expiresAt, instantToDate(previousStart)),
    gte(sessions.createdAt, instantToDate(currentStart)),
    lt(sessions.createdAt, instantToDate(end)),
  )

  const rows = yield* db.executeRows<{ bucketIndex: number; count: number }>(sql`
    select
      bucket_index as "bucketIndex",
      count(distinct user_id)::int as "count"
    from (
      select
        ${loginBucketExpr} as bucket_index,
        ${loginLogs.userId} as user_id
      from ${loginLogs}
      where ${loginWhere}
      union all
      select
        ${sessionBucketExpr} as bucket_index,
        ${sessions.userId} as user_id
      from ${sessions}
      inner join ${users} on ${eq(sessions.userId, users.id)}
      where ${sessionWhere}
    ) active_user_buckets
    group by bucket_index
  `)
  return rows.map((row): ActiveUserBucketCountRow => ({
    bucketIndex: Number(row.bucketIndex),
    count: Number(row.count),
  }))
})

/** 统计未删除用户总数与启用用户数。 */
export const countDashboardUsersRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        total: sql<number>`count(*)::int`,
        active: sql<number>`(count(*) filter (where ${users.status} = 'active'))::int`,
      })
      .from(users)
      .where(isNull(users.deletedAt)),
  )
  const row = rows[0]
  return {
    total: Number(row?.total ?? 0),
    active: Number(row?.active ?? 0),
  } satisfies UserCountSnapshot
})

/**
 * 在 SQL 侧按来源（webhook / export / import）与时间桶（`-1` 上期 / `0..N-1` 本期）
 * 聚合成功与失败任务数，通过 `UNION ALL` 合并为单次数据库往返。
 */
export const getAsyncTaskBucketStatsRepo = Effect.fnUntraced(function* (window: DashboardWindow) {
  const db = yield* DbService
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)

  const webhookBucketExpr = windowBucketIndexSql(webhookEvents.receivedAt, window)
  const exportBucketExpr = windowBucketIndexSql(exportJobs.createdAt, window)
  const importBucketExpr = windowBucketIndexSql(importJobs.createdAt, window)

  const rows = yield* db.use((d) =>
    unionAll(
      d
        .select({
          source: sql<AsyncTaskSource>`'webhook'`.as('source'),
          bucketIndex: webhookBucketExpr.as('bucket_index'),
          successCount:
            sql<number>`(count(*) filter (where ${webhookEvents.status} = 'processed'))::int`.as(
              'success_count',
            ),
          failureCount:
            sql<number>`(count(*) filter (where ${webhookEvents.status} = 'failed'))::int`.as(
              'failure_count',
            ),
        })
        .from(webhookEvents)
        .where(and(gte(webhookEvents.receivedAt, previousStart), lt(webhookEvents.receivedAt, end)))
        .groupBy(sql.raw('1, 2')),
      d
        .select({
          source: sql<AsyncTaskSource>`'export'`.as('source'),
          bucketIndex: exportBucketExpr.as('bucket_index'),
          successCount:
            sql<number>`(count(*) filter (where ${exportJobs.status} = 'succeeded'))::int`.as(
              'success_count',
            ),
          failureCount:
            sql<number>`(count(*) filter (where ${exportJobs.status} = 'failed'))::int`.as(
              'failure_count',
            ),
        })
        .from(exportJobs)
        .where(and(gte(exportJobs.createdAt, previousStart), lt(exportJobs.createdAt, end)))
        .groupBy(sql.raw('1, 2')),
      d
        .select({
          source: sql<AsyncTaskSource>`'import'`.as('source'),
          bucketIndex: importBucketExpr.as('bucket_index'),
          successCount:
            sql<number>`(count(*) filter (where ${importJobs.status} = 'succeeded'))::int`.as(
              'success_count',
            ),
          failureCount:
            sql<number>`(count(*) filter (where ${importJobs.status} in ('failed', 'partial_failed')))::int`.as(
              'failure_count',
            ),
        })
        .from(importJobs)
        .where(and(gte(importJobs.createdAt, previousStart), lt(importJobs.createdAt, end)))
        .groupBy(sql.raw('1, 2')),
    ),
  )

  return rows.map((row): AsyncTaskBucketStatRow => ({
    source: row.source,
    bucketIndex: Number(row.bucketIndex),
    successCount: Number(row.successCount),
    failureCount: Number(row.failureCount),
  }))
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

/** 以公告与当前未软删用户的组合为统计单位；全员公告复用用户总数。 */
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
      where p.target_scope = 'departments' and ${users.deletedAt} is null
      union all
      select distinct p.id, ${users.id}
      from published p
      join ${roles} on ${roles.id} = any(p.target_role_ids)
      join ${userRoles} on ${userRoles.roleId} = ${roles.id}
      join ${users} on ${users.id} = ${userRoles.userId}
      where p.target_scope = 'roles' and ${roles.status} = 'active'
        and ${roles.deletedAt} is null and ${users.deletedAt} is null
    ), targeted_counts as (
      select count(*) as expected, count(${noticeReads.userId}) as actual
      from targeted t
      left join ${noticeReads} on ${noticeReads.noticeId} = t.notice_id and ${noticeReads.userId} = t.user_id
    )
    select (select count(*) from published) as "publishedCount",
      (select count(*) from published where target_scope = 'all')
        * (select count(*) from ${users} where ${users.deletedAt} is null) + expected as "expectedReads",
      (select count(*) from ${noticeReads}
        join published p on p.id = ${noticeReads.noticeId}
        join ${users} on ${users.id} = ${noticeReads.userId}
        where p.target_scope = 'all' and ${users.deletedAt} is null) + actual as "actualReads"
    from targeted_counts
  `)
  return {
    publishedCount: Number(row!.publishedCount),
    expectedReads: Number(row!.expectedReads),
    actualReads: Number(row!.actualReads),
  } satisfies NoticeReachSnapshot
})

export const queryOrgMetricsRepo = Effect.fnUntraced(function* (
  metric: AiOrgMetric,
  scope: DataScopePlan,
  since: Temporal.Instant,
  until: Temporal.Instant,
) {
  const db = yield* DbService
  const groupCount = count()
  const distinctUsers = countDistinct(users.id)
  const total = sql<number>`sum(count(*)) over ()`.mapWith(Number)
  return yield* match(metric)
    .with('users_by_status', () =>
      db.use((d) =>
        d
          .select({ key: users.status, label: users.status, count: groupCount, total })
          .from(users)
          .where(userScopeSql(scope))
          .groupBy(users.status)
          .orderBy(desc(groupCount), asc(users.status)),
      ),
    )
    .with('users_by_department', () =>
      db.use((d) =>
        d
          .select({
            key: departments.id,
            label: departments.name,
            code: departments.code,
            count: distinctUsers,
            total,
          })
          .from(users)
          .innerJoin(departments, eq(departments.id, users.departmentId))
          .where(
            and(
              userScopeSql(scope),
              isNull(departments.deletedAt),
              toScopeSql(scope, { departmentIdCol: departments.id }),
            ),
          )
          .groupBy(departments.id)
          .orderBy(desc(distinctUsers), asc(departments.id))
          .limit(50),
      ),
    )
    .with('audit_by_action', () =>
      db.use((d) =>
        d
          .select({ key: auditLogs.action, label: auditLogs.action, count: groupCount, total })
          .from(auditLogs)
          .where(
            and(
              gte(auditLogs.createdAt, since),
              lt(auditLogs.createdAt, until),
              auditScopeSql(scope),
            ),
          )
          .groupBy(auditLogs.action)
          .orderBy(desc(groupCount), asc(auditLogs.action))
          .limit(50),
      ),
    )
    .with('users_by_role', () =>
      db.use((d) =>
        Effect.gen(function* () {
          // 同一 SQL 快照分别对每角色和全集去重，一人多角色不会放大总人数。
          const rows = yield* d
            .select({
              key: roles.id,
              label: roles.name,
              code: roles.code,
              grandTotal: sql<boolean>`grouping(${roles.id}) = 1`,
              count: distinctUsers,
            })
            .from(users)
            .innerJoin(userRoles, eq(userRoles.userId, users.id))
            .innerJoin(roles, eq(roles.id, userRoles.roleId))
            .where(and(userScopeSql(scope), isNull(roles.deletedAt), eq(roles.status, 'active')))
            .groupBy(sql`grouping sets ((${roles.id}, ${roles.name}, ${roles.code}), ())`)
            .orderBy(desc(distinctUsers), asc(roles.id))
          const userCount = rows.find((row) => row.grandTotal)?.count ?? 0
          return rows.flatMap(({ grandTotal, ...row }) =>
            grandTotal ? [] : [{ ...row, total: userCount }],
          )
        }),
      ),
    )
    .exhaustive()
})
