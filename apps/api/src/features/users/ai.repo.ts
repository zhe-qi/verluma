import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { userDepartmentId } from '#shared/scope-strategy'
import { usersListWhere } from '#shared/users-list-filters'
import { dateToInstant } from '@verluma/db/columns'
import { users } from '@verluma/db/schema'

/** 诊断依次核对可见性、完整绑定和实际生效角色，三者必须来自同一份只读快照。 */
export const beginMenuSnapshot = Effect.gen(function* () {
  const db = yield* DbService
  yield* db.executeRows(sql`set transaction isolation level repeatable read, read only`)
})

function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { ownerIdCol: users.id, departmentIdCol: userDepartmentId }),
  )
}

export const proposalUserRepo = Effect.fnUntraced(function* (id: string, scope: DataScopePlan) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({
        id: users.id,
        name: users.name,
        username: users.username,
        status: users.status,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .where(and(eq(users.id, id), visibleUsers(scope))),
  )
  return row && { ...row, updatedAt: dateToInstant(row.updatedAt).toString() }
})

export const visibleProposalUsersRepo = Effect.fnUntraced(function* (
  ids: readonly string[],
  scope: DataScopePlan,
) {
  if (!ids.length) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), visibleUsers(scope))),
  )
})

// 多取一行识别超限，禁止把截断页当作完整集合。
export const disabledUserIdsRepo = Effect.fnUntraced(function* (
  departmentId: string,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: users.id, protected: users.isSuperAdmin })
      .from(users)
      .where(usersListWhere({ departmentId, status: 'disabled' }, scope))
      .orderBy(users.id)
      .limit(101),
  )
})
