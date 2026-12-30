import { and, asc, desc, eq, getColumns, gte, inArray, lt, type SQL } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { LOG_RETENTION_KEYS } from '#shared/log-retention'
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

  const entries = yield* db.use((d) => {
    // 时间索引可直接取页时保留独立计数，其余筛选只在窄行上做窗口计算。
    const offset = (input.page - 1) * input.pageSize
    const orderBy = [orderExpr, asc(auditLogs.id)]
    if (whereClause === undefined && orderCol === auditLogs.createdAt) {
      return d
        .select({ row: auditSummaryColumns, totalCount: d.$count(auditLogs, whereClause) })
        .from(auditLogs)
        .where(whereClause)
        .orderBy(...orderBy)
        .limit(input.pageSize)
        .offset(offset)
    }
    const page = d
      .select({ id: auditLogs.id, totalCount: windowTotalCountSql().as('page_total') })
      .from(auditLogs)
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(input.pageSize)
      .offset(offset)
      .as('page')
    return d
      .select({ row: auditSummaryColumns, totalCount: page.totalCount })
      .from(page)
      .innerJoin(auditLogs, eq(auditLogs.id, page.id))
      .orderBy(...orderBy)
  })

  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(auditLogs, whereClause)),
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

  const entries = yield* db.use((d) => {
    // 时间索引可直接取页时保留独立计数，其余筛选只在窄行上做窗口计算。
    const offset = (input.page - 1) * input.pageSize
    const orderBy = [orderExpr, asc(loginLogs.id)]
    if (orderCol === loginLogs.createdAt && !input.keyword) {
      return d
        .select({ row: loginLogs, totalCount: d.$count(loginLogs, whereClause) })
        .from(loginLogs)
        .where(whereClause)
        .orderBy(...orderBy)
        .limit(input.pageSize)
        .offset(offset)
    }
    const page = d
      .select({ id: loginLogs.id, totalCount: windowTotalCountSql().as('page_total') })
      .from(loginLogs)
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(input.pageSize)
      .offset(offset)
      .as('page')
    return d
      .select({ row: loginLogs, totalCount: page.totalCount })
      .from(page)
      .innerJoin(loginLogs, eq(loginLogs.id, page.id))
      .orderBy(...orderBy)
  })

  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(loginLogs, whereClause)),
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
