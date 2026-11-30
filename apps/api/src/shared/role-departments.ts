import { and, eq, inArray, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { departments, roleDepartments } from '@verluma/db/schema'

/** 批量读取角色的自定义部门，软删除部门不再参与数据范围判定。 */
export const loadRoleDepartmentIds = Effect.fnUntraced(function* (roleIds: readonly string[]) {
  const grouped = new Map<string, string[]>()
  if (roleIds.length === 0) {
    return grouped
  }
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ roleId: roleDepartments.roleId, departmentId: roleDepartments.departmentId })
      .from(roleDepartments)
      .innerJoin(departments, eq(roleDepartments.departmentId, departments.id))
      .where(
        and(inArray(roleDepartments.roleId, [...new Set(roleIds)]), isNull(departments.deletedAt)),
      ),
  )
  for (const { roleId, departmentId } of rows) {
    const ids = grouped.get(roleId)
    if (ids) {
      ids.push(departmentId)
    } else {
      grouped.set(roleId, [departmentId])
    }
  }
  return grouped
})
