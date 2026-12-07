import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const scenarios = [
  {
    without: 'ai',
    tables: [
      'ai_conversations',
      'ai_messages',
      'ai_tool_executions',
      'ai_tool_execution_audit_logs',
    ],
  },
  { without: 'exports,imports', tables: ['export_jobs', 'import_jobs'] },
  // Ops 只提供管理接口，事件存储和接收 Webhook 的能力属于基础设施。
  { without: 'ops', tables: [] },
  { without: 'departments', tables: ['departments', 'user_departments', 'role_departments'] },
]
const compareNames = (left, right) => left.localeCompare(right, 'en')

function createdTables(sql) {
  return [...sql.matchAll(/^CREATE TABLE "([^"]+)"/gm)].map((match) => match[1]).sort(compareNames)
}

const root = join(import.meta.dirname, '../..')
const workspace = await mkdtemp(join(tmpdir(), 'verluma-matrix-'))
async function verify({ without, tables }, schemaTables) {
  const cwd = join(workspace, without)
  const pnpm = (...args) => execFileSync('pnpm', args, { cwd, stdio: 'inherit' })
  console.log(`\n验证裁剪 ${without}`)
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'create.mjs'), 'create', '--without', without, '--out', cwd],
    { stdio: 'inherit' },
  )
  for (const id of without.split(',')) {
    for (const path of ['apps/api/src/features', 'libs/contract/src/domains']) {
      assert.ok(!existsSync(join(cwd, path, id)), `仍保留 ${path}/${id}`)
    }
  }
  const migrations = join(cwd, 'libs/db/migrations')
  const entries = await readdir(migrations)
  assert.equal(entries.length, 1)
  assert.match(entries[0], /_initial$/)
  const sql = await readFile(join(migrations, entries[0], 'migration.sql'), 'utf8')
  assert.deepEqual(
    createdTables(sql),
    schemaTables.filter((name) => !tables.includes(name)).sort(compareNames),
  )
  pnpm('install', '--frozen-lockfile')
  execFileSync(process.execPath, ['--input-type=module', '-', JSON.stringify(createdTables(sql))], {
    cwd: join(cwd, 'libs/db'),
    input: await readFile(join(import.meta.dirname, 'verify-database.mjs')),
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  pnpm('test', 'apps/admin/src/config/module-fallbacks.test.ts')
  pnpm('gen:check')
  pnpm('--filter', '@verluma/db', 'db:check-ddl')
  pnpm('--filter', '@verluma/authz', 'authz:validate')
  pnpm('typecheck')
  pnpm('--filter', '@verluma/api', 'build')
  pnpm('--filter', '@verluma/admin', 'build')
  if (without === 'departments') {
    pnpm(
      'test',
      'apps/api/src/features/auth/service.test.ts',
      'apps/api/src/features/roles/service.test.ts',
      'apps/api/src/features/users/service.test.ts',
      'libs/authz/src/authz.test.ts',
    )
  }
  console.log(`通过：裁剪 ${without}，初始迁移 ${createdTables(sql).length} 张表`)
  await rm(cwd, { recursive: true, force: true })
}

try {
  // 从完整 Drizzle schema 获取表清单，再与每份真实初始迁移核对。
  const schemaTables = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { getTableName, isTable } from 'drizzle-orm'
    import * as schema from './src/schema/index.ts'
    console.log(JSON.stringify(Object.values(schema).filter(isTable).map(getTableName)))
  `,
      ],
      { cwd: join(root, 'libs/db'), encoding: 'utf8' },
    ),
  )
  for (const scenario of scenarios) {
    // oxlint-disable-next-line no-await-in-loop -- 每组独占临时工作区，释放依赖和构建产物后再验证下一组。
    await verify(scenario, schemaTables)
  }
  console.log('裁剪矩阵 4/4 通过')
} finally {
  await rm(workspace, { recursive: true, force: true })
}
