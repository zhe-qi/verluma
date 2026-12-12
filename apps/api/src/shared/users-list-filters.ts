import { and, eq, exists, isNull, sql } from 'drizzle-orm'

import type { ListUsersInput } from '@verluma/contract'
import { roles, userRoles, users } from '@verluma/db/schema'

import { toScopeSql, type DataScopePlan } from './scope-sql.ts'
import { userDepartmentFilter, usersInDepartments } from './scope-strategy.ts'
import { keywordFilter } from './sql-filters.ts'

/**
 * 按角色筛选用户的 `EXISTS` 半连接谓词：一人绑定多角色时主行仍只出现一次，
 * 分页 `COUNT(*)` 与当页数据都不会被 `user_roles` 关联放大。
 * 角色口径与列表装配角色时完全一致：关联表命中且角色未软删除、处于启用状态。
 */
const hasActiveRoleFilter = (roleId: string) =>
  exists(
    sql`(select 1
         from ${userRoles}
         inner join ${roles} on ${roles.id} = ${userRoles.roleId}
         where ${userRoles.userId} = ${users.id}
           and ${userRoles.roleId} = ${roleId}
           and ${roles.status} = 'active'
           and ${roles.deletedAt} is null)`,
  )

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
    userDepartmentFilter(input.departmentId, input.excludeDepartmentId),
    input.status ? eq(users.status, input.status) : undefined,
    input.roleId ? hasActiveRoleFilter(input.roleId) : undefined,
    keywordFilter(input.keyword, [users.name, users.email, users.username]),
  )
}
