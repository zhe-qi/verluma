import { createRequire } from 'node:module'
import { resolve } from 'node:path'

import { expect, it } from 'vitest'

const dbPackage = createRequire(new URL('../../libs/db/package.json', import.meta.url))
const { PGlite } = dbPackage('@electric-sql/pglite')
const { btree_gist } = dbPackage('@electric-sql/pglite/contrib/btree_gist')
const { pg_trgm } = dbPackage('@electric-sql/pglite/contrib/pg_trgm')
const { readMigrationFiles } = dbPackage('drizzle-orm/migrator')
const { drizzle } = dbPackage('drizzle-orm/pglite')
const { migrate } = dbPackage('drizzle-orm/pglite/migrator')
const migrationsFolder = resolve(import.meta.dirname, '../../libs/db/migrations')

it('模板基线只在第三份迁移写入注释', () => {
  const baseline = readMigrationFiles({ migrationsFolder }).slice(0, 3)
  expect(baseline.map(({ name }) => name.replace(/^\d{14}_/, ''))).toEqual([
    'init',
    'custom',
    'comment',
  ])
  const [init, custom, comment] = baseline
  expect([...init.sql, ...custom.sql].join('\n')).not.toContain('COMMENT ON')
  for (const statement of comment.sql) {
    expect(statement).toMatch(/^(?:--[^\n]*\n)?\s*COMMENT ON (?:TYPE|TABLE|COLUMN) /)
  }
})

it('初始迁移创建审批表，自定义迁移安装更新时间触发器，注释迁移写入中文说明', async () => {
  const pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
  try {
    const db = drizzle({ client: pg })
    await migrate(db, { migrationsFolder })
    const tables = await pg.query(
      "select tablename from pg_tables where schemaname = 'public' and starts_with(tablename, 'approval_') order by tablename",
    )
    expect(tables.rows.map((row) => row.tablename)).toEqual([
      'approval_active_definitions',
      'approval_assignments',
      'approval_business_executions',
      'approval_definitions',
      'approval_events',
      'approval_instances',
      'approval_nodes',
      'approval_notifications',
      'approval_versions',
      'approval_votes',
    ])
    const triggers = await pg.query(
      "select tgname from pg_trigger where tgname in ('approval_definitions_set_updated_at', 'approval_instances_set_updated_at') and tgenabled = 'O'",
    )
    expect(triggers.rows).toHaveLength(2)
    const comments = await pg.query(
      "select obj_description('approval_active_definitions'::regclass) as comment",
    )
    expect(comments.rows).toEqual([{ comment: '审批业务当前生效的流程绑定' }])

    await pg.exec(`
      INSERT INTO approval_definitions (key, name, business_type, graph)
      VALUES ('test', '测试流程', 'notice.publish', '{}');
    `)
    await migrate(db, { migrationsFolder })
    expect(
      (await pg.query("select name from approval_definitions where key = 'test'")).rows,
    ).toEqual([{ name: '测试流程' }])
  } finally {
    await pg.close()
  }
})
