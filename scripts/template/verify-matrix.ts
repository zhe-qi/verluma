import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { Effect } from 'effect'

import { runScript, tryAsync, trySync } from '../effect-script.ts'
import { moduleDeliverables } from './modules.gen.mjs'

const compareNames = (left: string, right: string) => left.localeCompare(right, 'en')

// 可裁剪模块的真源是生成清单：新增可选模块后，「全删」场景自动覆盖它，不会静默漏测。
const optionalModules = Object.keys(moduleDeliverables).sort(compareNames)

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
  // 最小核：所有可选模块全部移除。增量装配的地基是「core 单独可构建、可迁移、测试通过」，
  // 此前 4 个场景都是「删掉一个/一组」，从未验证过全删。
  {
    without: optionalModules.join(','),
    tables: [
      'ai_conversations',
      'ai_messages',
      'ai_tool_executions',
      'ai_tool_execution_audit_logs',
      'departments',
      'user_departments',
      'role_departments',
      'export_jobs',
      'import_jobs',
    ],
  },
]

// 场景并集必须覆盖全部可裁剪模块；否则新增模块只会跑进「全删」场景，单删路径无人验证。
const coveredModules = new Set(scenarios.flatMap(({ without }) => without.split(',')))
const uncoveredModules = optionalModules.filter((id) => !coveredModules.has(id))
if (uncoveredModules.length > 0) {
  throw new Error(`裁剪矩阵缺少单模块场景：${uncoveredModules.join(', ')}`)
}

function createdTables(sql: string) {
  return [...sql.matchAll(/^CREATE TABLE "([^"]+)"/gm)].map((match) => match[1]!).sort(compareNames)
}

const root = join(import.meta.dirname, '../..')
const verify = Effect.fnUntraced(function* (
  workspace: string,
  { without, tables }: (typeof scenarios)[number],
  schemaTables: string[],
) {
  const cwd = join(workspace, without)
  const pnpm = (...args: string[]) =>
    trySync(() => execFileSync('pnpm', args, { cwd, stdio: 'inherit' }))
  console.log(`\n验证裁剪 ${without}`)
  yield* trySync(() =>
    execFileSync(
      process.execPath,
      [join(import.meta.dirname, 'create.ts'), 'create', '--without', without, '--out', cwd],
      { stdio: 'inherit' },
    ),
  )
  for (const id of without.split(',')) {
    for (const path of ['apps/api/src/features', 'libs/contract/src/domains']) {
      assert.ok(!existsSync(join(cwd, path, id)), `仍保留 ${path}/${id}`)
    }
  }
  const migrations = join(cwd, 'libs/db/migrations')
  const entries = yield* tryAsync(() => readdir(migrations))
  assert.equal(entries.length, 1)
  const initial = entries[0] ?? ''
  assert.match(initial, /_initial$/)
  const sql = yield* tryAsync(() => readFile(join(migrations, initial, 'migration.sql'), 'utf8'))
  assert.deepEqual(
    createdTables(sql),
    schemaTables.filter((name) => !tables.includes(name)).sort(compareNames),
  )
  // R8：guardExempt 随安装结果生成——已排除模块的表名不得出现在触发器豁免列表，
  // 已安装模块的表名必须出现。只检查豁免子句，避免误伤 `notice_target_scope` 等枚举值。
  const guardClause = sql.match(/AND table_name NOT IN \(([^)]*)\)/)?.[1] ?? ''
  const excluded = new Set(without.split(','))
  for (const [id, deliverable] of Object.entries(moduleDeliverables)) {
    for (const table of deliverable.guardExempt) {
      const listed = guardClause.includes(`'${table}'`)
      assert.equal(listed, !excluded.has(id), `触发器豁免列表与模块 ${id} 的安装状态不符：${table}`)
    }
  }
  yield* pnpm('install', '--frozen-lockfile')
  const verifier = yield* tryAsync(() => readFile(join(import.meta.dirname, 'verify-database.ts')))
  yield* trySync(() =>
    execFileSync(
      process.execPath,
      ['--input-type=module-typescript', '-', JSON.stringify(createdTables(sql))],
      {
        cwd: join(cwd, 'libs/db'),
        input: verifier,
        stdio: ['pipe', 'inherit', 'inherit'],
      },
    ),
  )
  yield* pnpm('test', 'apps/admin/src/config/module-fallbacks.test.ts')
  yield* pnpm('gen:check')
  yield* pnpm('--filter', '@verluma/db', 'db:check-ddl')
  yield* pnpm('--filter', '@verluma/authz', 'authz:validate')
  yield* pnpm('typecheck')
  // 每个场景都跑全量测试：过去只跑指定文件，导致 `--without departments` 长期假绿
  // （`scope-sql` / `slices` / `imports` / `resources` 的部门用例实际是红的）。
  yield* pnpm('test')
  yield* pnpm('--filter', '@verluma/api', 'build')
  yield* pnpm('--filter', '@verluma/admin', 'build')
  console.log(`通过：裁剪 ${without}，初始迁移 ${createdTables(sql).length} 张表`)
  yield* tryAsync(() => rm(cwd, { recursive: true, force: true }))
})

const main = Effect.gen(function* () {
  const workspace = yield* Effect.acquireRelease(
    tryAsync(() => mkdtemp(join(tmpdir(), 'verluma-matrix-'))),
    (directory) =>
      tryAsync(() => rm(directory, { recursive: true, force: true })).pipe(Effect.orDie),
  )
  // 从完整 Drizzle schema 获取表清单，再与每份真实初始迁移核对。
  const schemaTables: string[] = yield* trySync(() =>
    JSON.parse(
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
    ),
  )
  for (const scenario of scenarios) {
    // 每组独占临时工作区，释放依赖和构建产物后再验证下一组。
    yield* verify(workspace, scenario, schemaTables)
  }
  console.log(`裁剪矩阵 ${scenarios.length}/${scenarios.length} 通过`)
})

await runScript(Effect.scoped(main))
