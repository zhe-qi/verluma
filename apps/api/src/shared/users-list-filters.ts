import { and, eq, exists, isNull, sql } from 'drizzle-orm'

import type { ListUsersInput } from '@verluma/contract'
import { roles, userRoles, users } from '@verluma/db/schema'

import { activeRoleGrantSql } from './active-role-grant.ts'
import { toScopeSql, type DataScopePlan } from './data-scope/sql.ts'
import {
  userDepartmentFilter,
  userDepartmentId,
  usersInDepartments,
} from './data-scope/strategy.ts'
import { keywordFilter } from './sql-filters.ts'

/** 账号级授权归主部门，兼职仅使对应任职上的授权可见。 */
export function roleGrantScopeSql(scope: DataScopePlan) {
  return toScopeSql(scope, {
    departmentIdCol: sql<string | null>`coalesce(${userRoles.departmentId}, ${userDepartmentId})`,
    ownerIdCol: users.id,
  })
}

/**
 * 按角色筛选用户的 `EXISTS` 半连接谓词：一人绑定多角色时主行仍只出现一次，
 * 分页 `COUNT(*)` 与当页数据都不会被 `user_roles` 关联放大。
 * 角色口径与列表装配角色时完全一致：关联表命中且角色未软删除、处于启用状态。
 */
const hasActiveRoleFilter = (roleId: string, scope: DataScopePlan) => {
  const visible = roleGrantScopeSql(scope)
  return exists(
    sql`(select 1
         from ${userRoles}
         inner join ${roles} on ${roles.id} = ${userRoles.roleId}
         where ${userRoles.userId} = ${users.id}
           and ${userRoles.roleId} = ${roleId}
           and ${activeRoleGrantSql()}
           and ${visible ?? sql`true`})`,
  )
}

export function usersListWhere(
  input: Pick<
    ListUsersInput,
    'keyword' | 'status' | 'departmentId' | 'excludeDepartmentId' | 'roleId'
  >,
  scope: DataScopePlan,
) {
  return and(
    toScopeSql(scope, { departmentFilter: usersInDepartments, ownerIdCol: users.id }),
    isNull(users.deletedAt),
    // 只有本人或该任职可见时才按它筛选，避免经由总数反查用户在其他部门的关系。
    ...[input.departmentId, input.excludeDepartmentId].map((id) =>
      id
        ? toScopeSql(scope, {
            departmentIdCol: sql<string | null>`${id}::uuid`,
            ownerIdCol: users.id,
          })
        : undefined,
    ),
    userDepartmentFilter(input.departmentId, input.excludeDepartmentId),
    input.status ? eq(users.status, input.status) : undefined,
    input.roleId ? hasActiveRoleFilter(input.roleId, scope) : undefined,
    keywordFilter(input.keyword, [users.name, users.email, users.username]),
  )
}
