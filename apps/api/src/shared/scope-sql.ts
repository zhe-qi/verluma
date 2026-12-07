import { eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { type AnyPgColumn } from 'drizzle-orm/pg-core'
import { match } from 'ts-pattern'

import { scopeStrategyInstalled } from '../composition/scope-mode.gen.ts'
import { type DataScopePlan } from './scope-plan.ts'

export type { DataScopePlan } from './scope-plan.ts'

/**
 * Drizzle SQL 适配器（Driven Adapter）：把 `scope-plan.ts` 的纯计划投影为 `WHERE` 片段，
 * 是本模块唯一知道列对象的地方。壳层与纯逻辑一律使用 `#shared/scope-plan`，避免传递引入 `drizzle-orm`。
 *
 * 未提供部门列时自动退化为本人列；两者都缺失时返回恒假条件（fail-closed，稳定返回 0 行）。
 */
export function toScopeSql(
  plan: DataScopePlan,
  columns: {
    readonly departmentIdCol?: AnyPgColumn | SQL<string | null>
    readonly ownerIdCol?: AnyPgColumn
  },
): SQL | undefined {
  // 裁剪后即使接收到历史部门计划，也只能按归属人查询。
  const departmentIdCol = scopeStrategyInstalled ? columns.departmentIdCol : undefined
  return match(plan)
    .with({ kind: 'ALL' }, () => undefined)
    .with({ kind: 'DEPT_SET' }, ({ departmentIds, ownerId }) => {
      const deptFilter =
        departmentIdCol && departmentIds.length > 0
          ? inArray(sql<string>`${departmentIdCol}`, [...departmentIds])
          : undefined
      const ownerFilter = columns.ownerIdCol ? eq(columns.ownerIdCol, ownerId) : undefined
      if (deptFilter && ownerFilter) {
        return or(deptFilter, ownerFilter)
      }
      return deptFilter ?? ownerFilter ?? sql`false`
    })
    .with({ kind: 'DEPT' }, ({ departmentId, ownerId }) => {
      const deptFilter = departmentIdCol
        ? eq(sql<string>`${departmentIdCol}`, departmentId)
        : undefined
      const ownerFilter = columns.ownerIdCol ? eq(columns.ownerIdCol, ownerId) : undefined
      if (deptFilter && ownerFilter) {
        return or(deptFilter, ownerFilter)
      }
      return deptFilter ?? ownerFilter ?? sql`false`
    })
    .with({ kind: 'SELF' }, ({ ownerId }) =>
      columns.ownerIdCol ? eq(columns.ownerIdCol, ownerId) : sql`false`,
    )
    .exhaustive()
}
