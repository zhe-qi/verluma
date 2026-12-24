import { and, asc, count, gt, desc, eq, gte, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { type AnyPgColumn } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import {
  roles,
  userRoles,
  workbenchSelections as selections,
  workbenchVersions as versions,
  auditLogs,
  loginLogs,
  users,
} from '@verluma/db/schema'

import {
  DESKTOP_KEYWORDS,
  MOBILE_KEYWORDS,
  MODULE_TOP_LIMIT,
  OPEN_API_KEYWORDS,
  type ActiveUserBucketCountRow,
  type AuditBucketCountRow,
  type AuditModuleCountRow,
  type ClientChannelCountRow,
  type DashboardWindow,
  type LoginBucketStatRow,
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
function buildKeywordMatchSql(keywords: readonly string[]) {
  return sql.join(
    keywords.map((keyword) => sql`position(${keyword} in ua) > 0`),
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
  const where = and(
    scopeFilter,
    gte(loginLogs.createdAt, currentStart),
    lt(loginLogs.createdAt, end),
  )
  // OFFSET 0 阻止 PostgreSQL 展开子查询，避免每个关键词都重新计算 lower。
  const rows = yield* db.executeRows<ClientChannelCountRow>(sql`
    select case
      when ua is null then 'other'
      when ${buildKeywordMatchSql(OPEN_API_KEYWORDS)} then 'open_api'
      when ${buildKeywordMatchSql(MOBILE_KEYWORDS)} then 'mobile'
      when ${buildKeywordMatchSql(DESKTOP_KEYWORDS)} then 'desktop_web'
      else 'other'
    end as channel, count(*)::int as count
    from (
      select lower(${loginLogs.userAgent}) as ua from ${loginLogs}
      where ${where} offset 0
    ) agents
    group by 1
  `)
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
 * 在 SQL 侧基于 PG 冷审计 `login_logs` 成功登录事件去重统计本期与上期活跃用户数。
 */
export const getActiveUserCountsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  const previousStart = Temporal.Instant.fromEpochMilliseconds(window.previousStartMs)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)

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

  const rows = yield* db.executeRows<{
    currentActiveUsers: number
    previousActiveUsers: number
  }>(sql`
    select
      (
        select count(distinct ${loginLogs.userId})::int
        from ${loginLogs}
        where ${currentLoginWhere}
      ) as "currentActiveUsers",
      (
        select count(distinct ${loginLogs.userId})::int
        from ${loginLogs}
        where ${previousLoginWhere}
      ) as "previousActiveUsers"
  `)
  const row = rows[0]
  return {
    currentActiveUsers: Number(row?.currentActiveUsers ?? 0),
    previousActiveUsers: Number(row?.previousActiveUsers ?? 0),
  }
})

/** 在 SQL 侧按本期时间桶统计 `login_logs` 成功登录的去重活跃用户数。 */
export const getActiveUserBucketCountsRepo = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  window: DashboardWindow,
) {
  const db = yield* DbService
  const scopeFilter = loginScopeSql(scope)
  const currentStart = Temporal.Instant.fromEpochMilliseconds(window.currentStartMs)
  const end = Temporal.Instant.fromEpochMilliseconds(window.endMs)

  const loginBucketExpr = currentBucketIndexSql(loginLogs.createdAt, window)

  const loginWhere = and(
    scopeFilter,
    gte(loginLogs.createdAt, currentStart),
    lt(loginLogs.createdAt, end),
    isNotNull(loginLogs.userId),
    eq(loginLogs.eventType, 'login_success'),
    eq(loginLogs.status, 'success'),
  )

  const rows = yield* db.executeRows<{ bucketIndex: number; count: number }>(sql`
    select
      ${loginBucketExpr} as "bucketIndex",
      count(distinct ${loginLogs.userId})::int as "count"
    from ${loginLogs}
    where ${loginWhere}
    group by 1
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

// 在首次选择行尚不存在时也能串行核验权限、幂等和一分钟写入额度。
export const lockWorkbenchOwner = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  yield* db.use((d) =>
    d.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update'),
  )
  yield* db.use((d) =>
    d
      .select({ id: roles.id })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(and(eq(userRoles.userId, userId), isNull(roles.deletedAt)))
      .orderBy(asc(roles.id))
      .for('share', { of: roles }),
  )
})

export const getSelection = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ versionId: selections.versionId, revision: selections.revision })
      .from(selections)
      .where(eq(selections.userId, userId)),
  )
  return row ?? { versionId: null, revision: 0 }
})

export const changeSelection = Effect.fnUntraced(function* (
  userId: string,
  versionId: string | null,
  revision: number,
) {
  const db = yield* DbService
  const result = { revision: selections.revision }
  const [row] =
    revision === 0
      ? yield* db.use((d) =>
          d
            .insert(selections)
            .values({ userId, versionId, revision: 1 })
            .onConflictDoNothing({ target: selections.userId })
            .returning(result),
        )
      : yield* db.use((d) =>
          d
            .update(selections)
            .set({ versionId, revision: revision + 1, updatedAt: sql`clock_timestamp()` })
            .where(and(eq(selections.userId, userId), eq(selections.revision, revision)))
            .returning(result),
        )
  return row?.revision
})

const summary = {
  versionId: versions.id,
  sourceVersionId: versions.sourceVersionId,
  title: versions.title,
  createdAt: versions.createdAt,
}
const receipt = {
  versionId: versions.id,
  sourceVersionId: versions.sourceVersionId,
  title: versions.title,
  requestId: versions.requestId,
  revision: versions.revision,
  selected: versions.selected,
}

export const getOwnedVersion = Effect.fnUntraced(function* (userId: string, versionId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ ...summary, definition: versions.definition })
      .from(versions)
      .where(and(eq(versions.userId, userId), eq(versions.id, versionId))),
  )
  return row
})

export const getWorkbenchReceipt = Effect.fnUntraced(function* (userId: string, requestId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ ...receipt, requestHash: versions.requestHash })
      .from(versions)
      .where(and(eq(versions.userId, userId), eq(versions.requestId, requestId))),
  )
  return row
})

export const listWorkbenchVersions = Effect.fnUntraced(function* (
  userId: string,
  page: number,
  pageSize: number,
) {
  const db = yield* DbService
  const owned = eq(versions.userId, userId)
  const [total] = yield* db.use((d) => d.select({ value: count() }).from(versions).where(owned))
  const rows = yield* db.use((d) =>
    d
      .select(summary)
      .from(versions)
      .where(owned)
      .orderBy(desc(versions.createdAt), desc(versions.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  )
  return {
    items: rows.map((row) => ({ ...row, createdAt: row.createdAt.toString() })),
    total: total?.value ?? 0,
  }
})

export const canAppendVersion = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const recent = yield* db.use((d) =>
    d
      .select({ id: versions.id })
      .from(versions)
      .where(
        and(
          eq(versions.userId, userId),
          gt(versions.createdAt, sql`statement_timestamp() - interval '1 minute'`),
        ),
      )
      .limit(10),
  )
  return recent.length < 10
})

export const appendVersion = Effect.fnUntraced(function* (values: typeof versions.$inferInsert) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .insert(versions)
      .values({ ...values, createdAt: sql`clock_timestamp()` })
      .returning(receipt),
  )
  return row
})
