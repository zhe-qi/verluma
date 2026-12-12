import { and, asc, count, desc, eq, getColumns, gte, inArray, lt, type SQL } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { LOG_RETENTION_KEYS } from '#shared/log-retention'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListAuditLogsInput, type ListLoginLogsInput } from '@verluma/contract'
import { auditLogs, loginLogs, params } from '@verluma/db/schema'

type RetentionPredicate = (db: DrizzleDb) => SQL | undefined

const {
  beforeSnapshot: _before,
  afterSnapshot: _after,
  ...auditSummaryColumns
} = getColumns(auditLogs)

const AUDIT_LOG_SORT_COLUMNS = {
  action: auditLogs.action,
  resourceType: auditLogs.resourceType,
  createdAt: auditLogs.createdAt,
} as const

const LOGIN_LOG_SORT_COLUMNS = {
  eventType: loginLogs.eventType,
  status: loginLogs.status,
  createdAt: loginLogs.createdAt,
} as const

export const listAuditLogsRepo = Effect.fnUntraced(function* (
  input: ListAuditLogsInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: auditLogs.departmentId,
    ownerIdCol: auditLogs.actorId,
  })

  const whereClause = and(
    scopeFilter,
    input.action ? eq(auditLogs.action, input.action) : undefined,
    input.resourceType ? eq(auditLogs.resourceType, input.resourceType) : undefined,
    input.traceId ? eq(auditLogs.traceId, input.traceId) : undefined,
    keywordFilter(input.keyword, [
      auditLogs.actorName,
      auditLogs.action,
      auditLogs.resourceType,
      auditLogs.resourceId,
    ]),
  )
  const orderCol = AUDIT_LOG_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: auditSummaryColumns,
        // 全站按时间翻页时可分别走计数索引和时间索引，避免窗口函数先缓存全部日志快照。
        totalCount:
          whereClause === undefined && orderCol === auditLogs.createdAt
            ? d.$count(auditLogs)
            : windowTotalCountSql(),
      })
      .from(auditLogs)
      .where(whereClause)
      .orderBy(orderExpr, asc(auditLogs.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(auditLogs).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const listLoginLogsRepo = Effect.fnUntraced(function* (
  input: ListLoginLogsInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: loginLogs.departmentId,
    ownerIdCol: loginLogs.userId,
  })

  const whereClause = and(
    scopeFilter,
    input.eventType ? eq(loginLogs.eventType, input.eventType) : undefined,
    input.status ? eq(loginLogs.status, input.status) : undefined,
    input.username ? eq(loginLogs.username, input.username) : undefined,
    input.ipAddress ? eq(loginLogs.ipAddress, input.ipAddress) : undefined,
    input.startAt ? gte(loginLogs.createdAt, Temporal.Instant.from(input.startAt)) : undefined,
    // 半开区间 `[startAt, endAt)`：结束边界使用严格小于，避免重复统计恰好落在整点的事件
    input.endAt ? lt(loginLogs.createdAt, Temporal.Instant.from(input.endAt)) : undefined,
    keywordFilter(input.keyword, [
      loginLogs.username,
      loginLogs.userName,
      loginLogs.ipAddress,
      loginLogs.failureReason,
    ]),
  )
  const orderCol = LOGIN_LOG_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: loginLogs,
        // 时间索引可提前结束取页，独立计数避免窗口缓存全部日志。模糊搜索保留一次谓词求值。
        totalCount:
          orderCol === loginLogs.createdAt && !input.keyword
            ? d.$count(loginLogs, whereClause)
            : windowTotalCountSql(),
      })
      .from(loginLogs)
      .where(whereClause)
      .orderBy(orderExpr, asc(loginLogs.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) => d.select({ total: count() }).from(loginLogs).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const findAuditLogByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) => d.select().from(auditLogs).where(eq(auditLogs.id, id)).limit(1))
  return rows[0] ?? null
})

/** 读取日志保留天数相关系统参数的原始值与类型（缺失键不会出现在返回结果中） */
export const readLogRetentionDaysRepo = Effect.fnUntraced(function* () {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ key: params.key, value: params.value, valueType: params.valueType })
      .from(params)
      .where(inArray(params.key, Object.values(LOG_RETENTION_KEYS))),
  )
})

/** 分批删除早于 `cutoff` 的审计日志，单批最多 `batchLimit` 行，返回本批删除行数 */
export const deleteExpiredAuditLogsBatchRepo = Effect.fnUntraced(function* (
  cutoff: Temporal.Instant,
  batchLimit: number,
  predicates: readonly RetentionPredicate[],
) {
  const db = yield* DbService
  const result = yield* db.use((d) => {
    // 按创建时间升序锁定最早一批，并 FOR UPDATE SKIP LOCKED 跳过其它副本已锁行，实现多实例安全分批清理
    const victims = d
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(and(lt(auditLogs.createdAt, cutoff), ...predicates.map((predicate) => predicate(d))))
      .orderBy(asc(auditLogs.createdAt))
      .limit(batchLimit)
      .for('update', { skipLocked: true })
    return d.delete(auditLogs).where(inArray(auditLogs.id, victims))
  })
  return result.rowCount
})

/** 分批删除早于 `cutoff` 的登录日志，单批最多 `batchLimit` 行，返回本批删除行数 */
export const deleteExpiredLoginLogsBatchRepo = Effect.fnUntraced(function* (
  cutoff: Temporal.Instant,
  batchLimit: number,
) {
  const db = yield* DbService
  const result = yield* db.use((d) => {
    // 按创建时间升序锁定最早一批，并 FOR UPDATE SKIP LOCKED 跳过其它副本已锁行，实现多实例安全分批清理
    const victims = d
      .select({ id: loginLogs.id })
      .from(loginLogs)
      .where(lt(loginLogs.createdAt, cutoff))
      .orderBy(asc(loginLogs.createdAt))
      .limit(batchLimit)
      .for('update', { skipLocked: true })
    return d.delete(loginLogs).where(inArray(loginLogs.id, victims))
  })
  return result.rowCount
})

export const selectExpiredAuditLogsBatchRepo = Effect.fnUntraced(function* (
  cutoff: Temporal.Instant,
  batchLimit: number,
  predicates: readonly RetentionPredicate[],
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(auditLogs)
      .where(and(lt(auditLogs.createdAt, cutoff), ...predicates.map((predicate) => predicate(d))))
      .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
      .limit(batchLimit),
  )
})

export const deleteAuditLogsByIdsRepo = Effect.fnUntraced(function* (
  ids: readonly string[],
  predicates: readonly RetentionPredicate[],
) {
  if (ids.length === 0) {
    return 0
  }
  const db = yield* DbService
  const result = yield* db.use((d) =>
    d
      .delete(auditLogs)
      .where(and(inArray(auditLogs.id, [...ids]), ...predicates.map((predicate) => predicate(d)))),
  )
  return result.rowCount
})

export const selectExpiredLoginLogsBatchRepo = Effect.fnUntraced(function* (
  cutoff: Temporal.Instant,
  batchLimit: number,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(loginLogs)
      .where(lt(loginLogs.createdAt, cutoff))
      .orderBy(asc(loginLogs.createdAt), asc(loginLogs.id))
      .limit(batchLimit),
  )
})

export const deleteLoginLogsByIdsRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  if (ids.length === 0) {
    return 0
  }
  const db = yield* DbService
  const result = yield* db.use((d) => d.delete(loginLogs).where(inArray(loginLogs.id, [...ids])))
  return result.rowCount
})
