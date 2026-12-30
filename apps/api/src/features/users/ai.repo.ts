import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { userDepartmentIds } from '#shared/data-scope/strategy'
import { usersListWhere } from '#shared/users-list-filters'
import { dateToInstant } from '@verluma/db/columns'
import { users } from '@verluma/db/schema'

function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, {
      ownerIdCol: users.id,
      // 账号状态提案要求全部有效任职都在本次操作的交集内。无任职不能用空集合绕过。
      departmentFilter: (ids) =>
        sql`(${userDepartmentIds} <> '[]'::jsonb and ${userDepartmentIds} <@ to_jsonb(${sql.param(ids)}::uuid[]))`,
    }),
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
      .where(and(usersListWhere({ departmentId, status: 'disabled' }, scope), visibleUsers(scope)))
      .orderBy(users.id)
      .limit(101),
  )
})
