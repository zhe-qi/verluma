import { eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { type AnyPgColumn } from 'drizzle-orm/pg-core'
import { match } from 'ts-pattern'

import { type DataScopePlan } from './scope-plan.ts'

export type { DataScopePlan } from './scope-plan.ts'

/**
 * Drizzle SQL 适配器（Driven Adapter）：把 `scope-plan.ts` 的纯计划投影为 `WHERE` 片段，
 * 是本模块唯一知道列对象的地方。壳层与纯逻辑一律使用 `#shared/scope-plan`，避免传递引入 `drizzle-orm`。
 *
 * 是否启用部门维度只由 `columns.departmentIdCol` 决定：不传部门列的调用方只会得到按归属人的条件；
 * 未安装部门模块的工程中，主体也不会携带部门范围（见 `scope-plan.ts`），部门分支不会生效。
 * 两者都缺失时返回恒假条件（fail-closed，稳定返回 0 行）。纯核心因此无需询问「某个模块是否安装」。
 */
export function toScopeSql(
  plan: DataScopePlan,
  columns: {
    readonly departmentIdCol?: AnyPgColumn | SQL<string | null>
    readonly ownerIdCol?: AnyPgColumn
  },
): SQL | undefined {
  const departmentIdCol = columns.departmentIdCol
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
