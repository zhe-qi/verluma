// 由矩阵在派生项目的 libs/db 中通过标准输入执行，只加载该项目自己的依赖与 Schema。
import assert from 'node:assert/strict'
import process from 'node:process'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { Effect } from 'effect'

import { runCommentsCommand } from '@verluma/db-comments'

import { commentDescriptors } from './src/comments.ts'
import { seedDatabase } from './src/seed.ts'

const verify = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.sync(() => new PGlite({ extensions: { btree_gist, pg_trgm } })),
    (client) => Effect.tryPromise(() => client.close()).pipe(Effect.orDie),
  )
  yield* Effect.tryPromise(async () => {
    const db = drizzle({ client: pg })
    await migrate(db, { migrationsFolder: 'migrations' })
    const comments = await runCommentsCommand({
      command: 'check',
      descriptors: commentDescriptors,
      executor: pg,
    })
    assert.equal(comments.exitCode, 0)
    assert.equal(comments.changeCount, 0)
    await seedDatabase(db, { includeDemoData: true })
    const { rows } = await pg.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    )
    assert.deepEqual(rows.map((row) => row.tablename).sort(), JSON.parse(process.argv[2] ?? 'null'))
    const tenantTables = [
      'rls_opt_in_records',
      ...rows.map(({ tablename }) => tablename).filter((name) => name.startsWith('enterprise_')),
    ]
    const rls = await pg.query<{ relname: string }>(
      `select relname from pg_class
       where relnamespace = 'public'::regnamespace and relname = any($1::text[])
       and relrowsecurity and relforcerowsecurity`,
      [tenantTables],
    )
    assert.deepEqual(new Set(rls.rows.map(({ relname }) => relname)), new Set(tenantTables))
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
