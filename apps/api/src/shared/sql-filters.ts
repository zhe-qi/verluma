import { asc, desc, ilike, or, sql, type SQL } from 'drizzle-orm'
import { type AnyPgColumn } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { appError, type AppError } from '#shared/errors'
import { escapeLike, normalizeSearchKeyword } from '@verluma/contract'

/** 偏移分页在主排序值相同时始终按 ID 升序，游标分页另按游标方向处理。 */
export function offsetPageOrder(
  input: { page: number; pageSize: number; sortOrder: 'asc' | 'desc' },
  column: AnyPgColumn | SQL,
  id: AnyPgColumn,
) {
  return {
    orderBy: [input.sortOrder === 'desc' ? desc(column) : asc(column), asc(id)] as const,
    offset: (input.page - 1) * input.pageSize,
  }
}

/**
 * 关键词模糊匹配：对多列拼 `ILIKE '%关键词%'`（LIKE 通配符已转义），任一列命中即通过。
 * 关键词为空（`undefined` 或空串）时返回 `undefined`，交给 `and()` / `or()` 自行丢弃，调用方无需再写 `if`。
 */
export function keywordFilter(
  keyword: string | undefined,
  columns: readonly AnyPgColumn[],
): SQL | undefined {
  const value = normalizeSearchKeyword(keyword)
  if (!value) {
    return undefined
  }
  const pattern = `%${escapeLike(value)}%`
  return or(...columns.map((column) => ilike(column, pattern)))
}

/**
 * 强校验 `INSERT ... RETURNING` / `UPDATE ... RETURNING` 必有首行返回，消除 `row!` 非空断言。
 */
export function requireReturningRow<T>(
  rows: readonly T[],
  resourceLabel: string,
): Effect.Effect<T, AppError> {
  const first = rows[0]
  if (first === undefined) {
    return appError('INTERNAL_SERVER_ERROR', undefined, {
      why: `${resourceLabel}写入成功但未返回预期记录行`,
    })
  }
  return Effect.succeed(first)
}

/**
 * 窗口函数总行数投影：配合 `resolveWindowPage` 将分页 `COUNT(*)` 与数据查询合并为单条 SQL，
 * 天然兼容事务上下文（无跨并发 Fiber 问题）且保证 `total` 与当页数据处于同一事务快照。
 */
export function windowTotalCountSql() {
  return sql`count(*) over()`.mapWith(Number)
}

/**
 * 从携带 `totalCount` 窗口列的查询结果还原 `{ rows, total }`；
 * 仅当 `page > 1` 且当页越界返回 0 行时按需回退一次 `fallbackCount` 以返回准确总数。
 */
export function resolveWindowPage<TRow>(
  entries: ReadonlyArray<{ readonly row: TRow; readonly totalCount: number }>,
  page: number,
  fallbackCount: () => Effect.Effect<number, AppError>,
): Effect.Effect<{ readonly rows: TRow[]; readonly total: number }, AppError> {
  return Effect.gen(function* () {
    const first = entries[0]
    if (first !== undefined) {
      return {
        rows: entries.map((entry) => entry.row),
        total: first.totalCount,
      }
    }
    if (page <= 1) {
      return { rows: [], total: 0 }
    }
    const total = yield* fallbackCount()
    return { rows: [], total }
  })
}
