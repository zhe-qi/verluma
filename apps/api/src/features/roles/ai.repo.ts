import { and, asc, desc, eq, exists, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { usersInDepartments } from '#shared/scope-strategy'
import { keywordFilter } from '#shared/sql-filters'
import { roles, userRoles, users } from '@verluma/db/schema'

function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { ownerIdCol: users.id, departmentFilter: usersInDepartments }),
  )
}

export const semanticRolesRepo = Effect.fnUntraced(function* (
  input: { roleCode?: string; roleName?: string },
  scope: DataScopePlan,
  directory: boolean,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: roles.id, name: roles.name, code: roles.code })
      .from(roles)
      .where(
        and(
          isNull(roles.deletedAt),
          eq(roles.status, 'active'),
          input.roleCode ? eq(roles.code, input.roleCode) : undefined,
          keywordFilter(input.roleName, [roles.name]),
          directory
            ? undefined
            : exists(
                d
                  .select({ id: users.id })
                  .from(users)
                  .innerJoin(userRoles, eq(userRoles.userId, users.id))
                  .where(and(eq(userRoles.roleId, roles.id), visibleUsers(scope))),
              ),
        ),
      )
      .orderBy(desc(eq(roles.name, input.roleName ?? '')), asc(roles.name), asc(roles.id))
      .limit(6),
  )
})
