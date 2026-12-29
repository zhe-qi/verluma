import { sql, type AnyRelations } from 'drizzle-orm'
import type { PgAsyncDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'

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
    on conflict(user_id) where is_primary do update set department_id=excluded.department_id`)
}
