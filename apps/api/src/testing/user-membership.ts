import { sql, type AnyRelations } from 'drizzle-orm'
import type { PgAsyncDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { setUserDepartment } from '#shared/scope-strategy'
import { users } from '@verluma/db/schema'

type Fixture = typeof users.$inferInsert & { departmentId?: string | null }
function fixtureRows(input: Fixture | Fixture[]) {
  const rows = Array.isArray(input) ? input : [input]
  const memberships = new Map(rows.map((row) => [row.username, row.departmentId]))
  return { users: rows.map(({ departmentId: _departmentId, ...user }) => user), memberships }
}

export const insertTestUsers = Effect.fnUntraced(function* (input: Fixture | Fixture[]) {
  const db = yield* DbService
  const fixture = fixtureRows(input)
  const rows = yield* db.use((d) => d.insert(users).values(fixture.users).returning())
  for (const row of rows) {
    const id = fixture.memberships.get(row.username)
    if (id) {
      yield* setUserDepartment(row.id, id)
    }
  }
  return rows
})

export async function insertTestUsersAsync<R extends AnyRelations>(
  db: PgAsyncDatabase<PgQueryResultHKT, R>,
  input: Fixture | Fixture[],
) {
  const fixture = fixtureRows(input)
  return db.transaction(async (tx) => {
    const rows = await tx.insert(users).values(fixture.users).returning()
    const memberships = rows.flatMap((row) => {
      const departmentId = fixture.memberships.get(row.username)
      return departmentId ? [sql`(${row.id},${departmentId})`] : []
    })
    if (memberships.length) {
      await tx.execute(
        sql`insert into user_departments(user_id,department_id) values ${sql.join(memberships, sql`, `)}`,
      )
    }
    return rows
  })
}

export async function setTestDepartmentAsync<R extends AnyRelations>(
  db: PgAsyncDatabase<PgQueryResultHKT, R>,
  userId: string,
  departmentId: string | null,
) {
  if (departmentId === null) {
    await db.execute(sql`delete from user_departments where user_id = ${userId}`)
    return
  }
  await db.execute(sql`insert into user_departments (user_id,department_id)
    values (${userId},${departmentId})
    on conflict(user_id) do update set department_id=excluded.department_id`)
}
