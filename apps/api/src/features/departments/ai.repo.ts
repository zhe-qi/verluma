import { and, asc, count, eq, exists, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import type { DataScopePlan } from '#shared/data-scope/plan'
import { resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import type { ListUsersInput } from '@verluma/contract'
import { departments, userDepartments, users } from '@verluma/db/schema'

import { visibleUsers } from './scope-strategy.ts'

export type DepartmentPage = Pick<ListUsersInput, 'page' | 'pageSize'>
export type MemberPage = DepartmentPage & Pick<ListUsersInput, 'status'> & { departmentId: string }

export const listDepartmentMembersRepo = Effect.fnUntraced(function* (
  input: MemberPage,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const where = and(
    eq(userDepartments.departmentId, input.departmentId),
    isNull(departments.deletedAt),
    visibleUsers(scope),
    input.status ? eq(users.status, input.status) : undefined,
  )
  const entries = yield* db.use((d) =>
    d
      .select({
        row: {
          id: users.id,
          username: users.username,
          departmentId: userDepartments.departmentId,
          status: users.status,
        },
        totalCount: windowTotalCountSql(),
      })
      .from(userDepartments)
      .innerJoin(users, eq(userDepartments.userId, users.id))
      .innerJoin(departments, eq(userDepartments.departmentId, departments.id))
      .where(where)
      .orderBy(asc(users.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )
  return yield* resolveWindowPage(entries, input.page, () =>
    db
      .use((d) =>
        d
          .select({ total: count() })
          .from(userDepartments)
          .innerJoin(users, eq(userDepartments.userId, users.id))
          .innerJoin(departments, eq(userDepartments.departmentId, departments.id))
          .where(where),
      )
      .pipe(Effect.map(([row]) => row?.total ?? 0)),
  )
})

export const listDepartmentsWithDisabledMembersRepo = Effect.fnUntraced(function* (
  input: DepartmentPage,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  // 组织树可见不等于成员可见。先限制子查询中的成员，避免泄露匹配数或放大部门行。
  const where = and(
    isNull(departments.deletedAt),
    exists(sql`(select 1 from ${userDepartments}
      inner join ${users} on ${users.id} = ${userDepartments.userId}
      where ${userDepartments.departmentId} = ${departments.id}
        and ${users.status} = 'disabled'
        and ${visibleUsers(scope)})`),
  )
  const entries = yield* db.use((d) =>
    d
      .select({
        row: {
          id: departments.id,
          code: departments.code,
          name: departments.name,
          status: departments.status,
        },
        totalCount: windowTotalCountSql(),
      })
      .from(departments)
      .where(where)
      .orderBy(asc(departments.ancestors), asc(departments.sortOrder), asc(departments.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )
  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(departments, where)),
  )
})
