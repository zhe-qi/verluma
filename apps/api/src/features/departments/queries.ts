import { and, eq, isNull } from 'drizzle-orm'

import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { departments, userDepartments, users } from '@verluma/db/schema'

export const activeDepartment = and(isNull(departments.deletedAt), eq(departments.status, 'active'))

export function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    activeDepartment,
    toScopeSql(scope, { ownerIdCol: users.id, departmentIdCol: userDepartments.departmentId }),
  )
}
