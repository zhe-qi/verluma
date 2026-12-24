import { eq, inArray, or, sql, type SQL } from 'drizzle-orm'
import { type AnyPgColumn } from 'drizzle-orm/pg-core'
import { match } from 'ts-pattern'

import { hasDepartmentScope } from '../composition/scope-mode.gen.ts'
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
    readonly departmentFilter?: (ids: readonly string[]) => SQL
    readonly ownerIdCol?: AnyPgColumn
  },
): SQL | undefined {
  const ownerFilter = (id: string) => (columns.ownerIdCol ? eq(columns.ownerIdCol, id) : undefined)
  const departmentFilter = (ids: readonly string[]) => {
    if (!hasDepartmentScope || ids.length === 0) {
      return undefined
    }
    if (columns.departmentFilter) {
      return columns.departmentFilter(ids)
    }
    if (!columns.departmentIdCol) {
      return undefined
    }
    const col = sql<string>`${columns.departmentIdCol}`
    return ids.length === 1 ? eq(col, ids[0]!) : inArray(col, [...ids])
  }
  return match(plan)
    .with({ kind: 'NONE' }, () => sql`false`)
    .with({ kind: 'ALL' }, () => undefined)
    .with(
      { kind: 'DEPT_SET' },
      ({ departmentIds, ownerId }) =>
        or(departmentFilter(departmentIds), ownerFilter(ownerId)) ?? sql`false`,
    )
    .with(
      { kind: 'DEPT' },
      ({ departmentId, ownerId }) =>
        or(departmentFilter([departmentId]), ownerFilter(ownerId)) ?? sql`false`,
    )
    .with({ kind: 'SELF' }, ({ ownerId }) => ownerFilter(ownerId) ?? sql`false`)
    .exhaustive()
}
