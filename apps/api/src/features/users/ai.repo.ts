import { and, eq, inArray, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { userDepartmentId } from '#shared/scope-strategy'
import { dateToInstant } from '@verluma/db/columns'
import { users } from '@verluma/db/schema'

function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { ownerIdCol: users.id, departmentIdCol: userDepartmentId }),
  )
}

export const proposalUserRepo = Effect.fnUntraced(function* (
  id: string,
  scope: DataScopePlan,
  lock: boolean,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => {
    const q = d
      .select({
        id: users.id,
        name: users.name,
        username: users.username,
        status: users.status,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .where(and(eq(users.id, id), visibleUsers(scope)))
    return lock ? q.for('update') : q
  })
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
