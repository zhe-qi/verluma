// 由矩阵在派生项目的 libs/db 中通过标准输入执行，只加载该项目自己的依赖与 Schema。
import assert from 'node:assert/strict'
import process from 'node:process'

import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { Effect } from 'effect'

import { seedDatabase } from './src/seed.ts'

const verify = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.sync(() => new PGlite({ extensions: { pg_trgm } })),
    (client) => Effect.tryPromise(() => client.close()).pipe(Effect.orDie),
  )
  yield* Effect.tryPromise(async () => {
    const db = drizzle({ client: pg })
    await migrate(db, { migrationsFolder: 'migrations' })
    await seedDatabase(db, { includeDemoData: true })
    const { rows } = await pg.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    )
    assert.deepEqual(rows.map((row) => row.tablename).sort(), JSON.parse(process.argv[2] ?? 'null'))
    const rls = await pg.query(
      "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'public.rls_opt_in_records'::regclass",
    )
    assert.deepEqual(rls.rows, [{ relrowsecurity: true, relforcerowsecurity: true }])
    const missing = await pg.query(
      `
    select c.table_name from information_schema.columns c
    where c.table_schema = 'public' and c.column_name = 'updated_at'
      and c.table_name <> ALL($1::text[])
      and not exists (
        select 1 from pg_trigger t where t.tgrelid = to_regclass(format('public.%I', c.table_name))
          and t.tgname = c.table_name || '_set_updated_at' and t.tgenabled = 'O'
      )
  `,
      [JSON.parse(process.argv[3]!)],
    )
    assert.deepEqual(missing.rows, [])
  })
})

await Effect.runPromise(Effect.scoped(verify))
