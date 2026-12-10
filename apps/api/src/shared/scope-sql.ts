import { eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { type AnyPgColumn } from 'drizzle-orm/pg-core'
import { match } from 'ts-pattern'

import { hasDepartmentScope } from '../composition/scope-strategy.gen.ts'
import { type DataScopePlan } from './scope-plan.ts'

export type { DataScopePlan } from './scope-plan.ts'

/**
 * Drizzle SQL 适配器（Driven Adapter）：把 `scope-plan.ts` 的纯计划投影为 `WHERE` 片段，
 * 是本模块唯一知道列对象的地方。壳层与纯逻辑一律使用 `#shared/scope-plan`，避免传递引入 `drizzle-orm`。
 *
 * 裁剪部门后，历史计划只能按归属人过滤。缺少可用归属列时返回恒假条件。
 */
export function toScopeSql(
  plan: DataScopePlan,
  columns: {
    readonly departmentIdCol?: AnyPgColumn | SQL<string | null>
    readonly ownerIdCol?: AnyPgColumn
  },
): SQL | undefined {
  const departmentIdCol = hasDepartmentScope ? columns.departmentIdCol : undefined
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
