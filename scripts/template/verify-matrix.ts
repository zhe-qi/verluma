import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { Effect } from 'effect'

import { runScript, tryAsync, trySync } from '../effect-script.ts'
import { readMatrixChanges } from '../verify/ci.mjs'
import { moduleDeliverables } from './modules.gen.mjs'
import {
  anyOfModules,
  guardExemptTables,
  planTemplateMatrix,
  requiredModules,
  tableModules,
} from './modules.mjs'

const compareNames = (left: string, right: string) => left.localeCompare(right, 'en')

interface Scenario {
  selected: string[]
  without: string[]
}

interface SchemaSource {
  file: string
  tables: string[]
}

function createdTables(sql: string) {
  return [...sql.matchAll(/^CREATE TABLE "([^"]+)"/gm)].map((match) => match[1]!).sort(compareNames)
}

const root = join(import.meta.dirname, '../..')
const verify = Effect.fnUntraced(function* (
  workspace: string,
  { selected, without }: Scenario,
  schemaSources: SchemaSource[],
  checkActive: boolean,
) {
  const label = selected.length ? selected.join(',') : 'core'
  const cwd = join(workspace, label)
  const components = tableModules.filter((id: string) => selected.includes(id))
  const env = {
    ...process.env,
    EXCELIZE_BIN_PATH: undefined,
    VERLUMA_CSV_ASSET_DIR: undefined,
    TYPST_BIN_PATH: undefined,
    TYPST_FONT_DIR: undefined,
  }
  const pnpm = (...args: string[]) =>
    trySync(() => execFileSync('pnpm', args, { cwd, env, stdio: 'inherit' }))
  console.log(`\n验证装配 core + ${selected.join(', ') || '无可选模块'}`)
  yield* trySync(() =>
    execFileSync(
      process.execPath,
      [
        join(import.meta.dirname, 'create.ts'),
        'create',
        '--out',
        cwd,
        ...(components.length ? ['--tables', components.join(',')] : []),
        ...(without.length ? ['--without', without.join(',')] : []),
      ],
      { stdio: 'inherit' },
    ),
  )
  for (const id of without) {
    for (const path of ['apps/api/src/features', 'libs/contract/src/domains']) {
      assert.ok(!existsSync(join(cwd, path, id)), `仍保留 ${path}/${id}`)
    }
  }
  for (const file of [
    'scripts/deploy/preset.json',
    'scripts/deploy/compose/compose.yml',
    'scripts/deploy/compose/compose.redis.yml',
    'scripts/deploy/storage/compose.storage.yml',
    'scripts/deploy/workflow/compose.workflow.yml',
    'scripts/deploy/manage.mjs',
    'scripts/deploy/verify.mjs',
    'apps/api/dev/deployment-check.mjs',
    'apps/api/dev/state-transfer.mjs',
  ]) {
    assert.ok(existsSync(join(cwd, file)), `派生工程缺少部署文件 ${file}`)
  }
  const checks = ['ops', 'departments', 'approvals'].filter((id) => selected.includes(id))
  const transfers = selected.includes('exports') && selected.includes('imports')
  if (transfers) {
    checks.push('transfers')
  }
  const files = checks.map((name) => name + '.mjs')
  if (transfers && selected.includes('approvals')) {
    files.push('approved-export.mjs')
  }
  const checkDir = join(cwd, 'apps/api/dev/deployment-check')
  const actual = existsSync(checkDir) ? yield* tryAsync(() => readdir(checkDir)) : []
  assert.deepEqual(actual.sort(), files.sort())
  const migrations = join(cwd, 'libs/db/migrations')
  const entries = yield* tryAsync(() => readdir(migrations))
  entries.sort()
  assert.deepEqual(
    entries.map((name) => name.replace(/^\d{14}_/, '')),
    ['init', 'custom', 'comment'],
  )
  const readMigration = (name: string) =>
    tryAsync(() => readFile(join(migrations, name, 'migration.sql'), 'utf8'))
  const init = yield* readMigration(entries[0]!)
  const custom = yield* readMigration(entries[1]!)
  const comment = yield* readMigration(entries[2]!)
  assert.doesNotMatch(init, /COMMENT ON|pg_trgm|user_live_search_idx/)
  assert.doesNotMatch(custom, /COMMENT ON/)
  assert.match(
    custom,
    /CREATE EXTENSION IF NOT EXISTS pg_trgm;.*CREATE INDEX "user_live_search_idx"/s,
  )
  assert.match(comment, /^COMMENT ON /m)
  assert.doesNotMatch(comment, /^(?:CREATE|ALTER|DROP) /m)
  const tables = createdTables(init)
  const agent = selected.includes('ai') || selected.includes('external')
  for (const file of [
    'apps/api/src/features/proposals/router.ts',
    'apps/admin/src/features/proposals/review.tsx',
    'libs/contract/src/domains/proposals/admin.ts',
    'apps/api/src/features/dict-health/agent.ts',
  ]) {
    assert.equal(existsSync(join(cwd, file)), agent, file)
  }
  assert.equal(tables.includes('proposals'), agent)
  assert.equal(tables.includes('ai_runs'), selected.includes('ai'))
  const memory = selected.includes('ai') && selected.includes('context-engine')
  assert.equal(tables.includes('memory_owners'), memory)
  assert.equal(tables.includes('memory_sources'), memory)
  // 存量主库的回退表不属于新建工程。所有模板均使用标准会话表。
  assert.ok(tables.includes('session'))
  assert.equal(tables.includes('state_sessions'), false)
  const expectedTables = schemaSources
    .filter(({ file }) => file !== 'libs/db/src/schema/legacy-sessions.ts')
    .filter(
      ({ file }) =>
        !anyOfModules(file).length ||
        anyOfModules(file).some((id: string) => selected.includes(id)),
    )
    .filter(({ file }) => requiredModules(file).every((id: string) => selected.includes(id)))
    .flatMap(({ tables }) => tables)
  assert.deepEqual(tables, [...new Set(expectedTables)].sort(compareNames))
  // R8：guardExempt 随安装结果生成——已排除模块的表名不得出现在触发器豁免列表，
  // 已安装模块的表名必须出现。只检查豁免子句，避免误伤 `notice_target_scope` 等枚举值。
  const guardClause = custom.match(/AND table_name NOT IN \(([^)]*)\)/)?.[1] ?? ''
  for (const [id, deliverable] of Object.entries(moduleDeliverables)) {
    for (const table of deliverable.guardExempt) {
      const listed = guardClause.includes(`'${table}'`)
      assert.equal(
        listed,
        selected.includes(id),
        `触发器豁免列表与模块 ${id} 的安装状态不符：${table}`,
      )
    }
  }
  yield* pnpm('install', '--frozen-lockfile')
  const browserPlan = yield* trySync(() =>
    execFileSync('pnpm', ['--silent', 'deployment:check', '--plan'], {
      cwd,
      env,
      encoding: 'utf8',
    }),
  )
  assert.equal(browserPlan.trim(), ['core', ...checks].join(' '))
  const apiPackage = yield* tryAsync(() => readFile(join(cwd, 'apps/api/package.json'), 'utf8'))
  assert.equal(apiPackage.includes('"fflate"'), transfers || selected.includes('excelize'))
  assert.equal(
    apiPackage.includes('"saxes"'),
    selected.includes('context-engine') || selected.includes('enterprise-identity'),
  )
  const lock = yield* tryAsync(() => readFile(join(cwd, 'verluma.lock'), 'utf8'))
  assert.deepEqual(JSON.parse(lock).modules, selected)
  const dependencies = yield* tryAsync(() => readFile(join(cwd, 'pnpm-lock.yaml'), 'utf8'))
  for (const pkg of tableModules) {
    const included = selected.includes(pkg)
    assert.equal(existsSync(join(cwd, 'libs', pkg)), included, pkg)
    assert.equal(apiPackage.includes('"@verluma/' + pkg + '"'), included, pkg)
    assert.equal(dependencies.includes('libs/' + pkg + ':'), included, pkg)
    const test = (pkg === 'csv' ? 'csv' : 'xlsx') + '.component.test.ts'
    assert.equal(
      existsSync(join(cwd, 'apps/api/src/infra/context-engine', test)),
      included && selected.includes('context-engine'),
      test,
    )
  }
  const printing = selected.includes('printing')
  const enterprise = selected.includes('enterprise-identity')
  for (const path of [
    'apps/admin/src/features/auth/enterprise-identity/index.tsx',
    'apps/admin/src/features/system/enterprise-identity',
    'apps/admin/src/routes/_authenticated/system/enterprise-identity.tsx',
    'apps/api/src/http/plugins/enterprise-events.plugin.ts',
    'apps/api/src/infra/enterprise-identity/dingtalk-stream.ts',
    'apps/api/src/infra/enterprise-identity/feishu-stream.ts',
    'apps/api/src/infra/enterprise-identity/login.ts',
    'apps/api/src/infra/enterprise-identity/login-provider.ts',
  ]) {
    assert.equal(existsSync(join(cwd, path)), enterprise, path)
  }
  const enterpriseBinding = yield* tryAsync(() =>
    readFile(join(cwd, 'apps/admin/src/app/modules/enterprise-identity.gen.ts'), 'utf8'),
  )
  assert.ok(
    enterpriseBinding.includes(
      enterprise ? 'enterprise-identity.installed' : 'enterprise-identity.absent',
    ),
  )
  assert.equal(existsSync(join(cwd, 'libs/typst')), printing)
  assert.equal(existsSync(join(cwd, 'apps/admin/src/features/printing')), printing)
  assert.equal(existsSync(join(cwd, 'apps/api/src/http/plugins/printing.plugin.ts')), printing)
  const binding = yield* tryAsync(() =>
    readFile(join(cwd, 'apps/admin/src/app/modules/printing.gen.ts'), 'utf8'),
  )
  assert.ok(binding.includes(printing ? 'printing.installed' : 'printing.absent'))
  for (const locale of ['en', 'zh-CN']) {
    const messages = yield* tryAsync(() =>
      readFile(join(cwd, 'apps/admin/messages', locale + '.json'), 'utf8'),
    )
    assert.equal(messages.includes('"printing_preview"'), printing)
    assert.equal(messages.includes('"nav_enterprise_identity"'), enterprise)
    assert.equal(messages.includes('"enterprise_identity_login_managed"'), enterprise)
  }
  if (printing) {
    yield* pnpm('build:printing')
  } else {
    for (const file of [
      'Dockerfile',
      'apps/admin/Dockerfile',
      'package.json',
      'apps/api/package.json',
      'pnpm-lock.yaml',
      '.github/workflows/ci.yml',
      'apps/api/vite.config.ts',
      'scripts/deploy/bundle.mjs',
    ]) {
      const contents = yield* tryAsync(() => readFile(join(cwd, file), 'utf8'))
      // 锁文件的 Base64 校验值可能恰好包含 typST，仍需检查包名和链接路径。
      const source =
        file === 'pnpm-lock.yaml'
          ? contents.replaceAll(/integrity: sha512-[A-Za-z0-9+/]{86}==/g, '')
          : contents
      assert.doesNotMatch(source, /typst|printing-check|:printing/i, file)
    }
  }
  if (components.length) {
    // CSV 构建含读写冒烟。Excelize 另验证派生工程内的二进制，完整引擎测试由主 CI 负责。
    yield* pnpm('build:transfers')
  }
  if (selected.includes('excelize')) {
    yield* trySync(() =>
      execFileSync(process.execPath, ['libs/excelize/scripts/check.mjs'], {
        cwd,
        env: { ...env, NODE_ENV: 'test' },
        stdio: 'inherit',
      }),
    )
  }
  // Ops 等模块没有专属数据表，迁移通过仍不足以证明目标工程实际注册了它。
  const registry: {
    installed: string[]
    active: string[]
    approvals: boolean
    approvalActions: string[]
    approvalTasks: string[]
    inbox: string[]
  } = yield* trySync(() =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import assert from 'node:assert/strict'
      import { randomUUID } from 'node:crypto'
      import { Effect, Layer } from 'effect'
      import { moduleRegistry } from './apps/api/src/composition/modules.gen.ts'
      import { tableComponents } from './apps/api/src/composition/table-components.gen.ts'
      import { createAppHatchetTasks } from './apps/api/src/composition/tasks.ts'
      import { ACTIONS, adminContract } from './libs/contract/src/index.ts'
      const installed = moduleRegistry.installedModuleIds
      const hasContext = installed.includes('context-engine')
      const formats = ['csv', 'xlsx'].filter(format => installed.includes(format === 'csv' ? 'csv' : 'excelize'))
      assert.deepEqual(Object.keys(tableComponents).sort(), formats)
      if (hasContext) {
        const { openParsers } = await import('./apps/api/src/infra/context-engine/components.ts')
        const { parser, close } = await openParsers(tableComponents)
        try {
          assert.deepEqual(parser.formats, formats)
        } finally {
          await close()
        }
      }
      assert.equal(Object.hasOwn(adminContract, 'contextEngine'), hasContext)
      for (const action of ['context:read', 'context:write']) {
        assert.equal(Object.hasOwn(ACTIONS, action), hasContext)
      }
      assert.equal(createAppHatchetTasks().some(task => task.name === 'context-engine.build'), hasContext)
      assert.equal(createAppHatchetTasks(false, {}).some(task => task.name === 'context-engine.build'), false)
      assert.equal(createAppHatchetTasks().some(task => task.name === 'context-engine.memory'), hasContext && installed.includes('ai'))
      assert.equal(createAppHatchetTasks(false, {}).some(task => task.name === 'context-engine.memory'), false)
      const hasEnterprise = installed.includes('enterprise-identity')
      assert.equal(Object.hasOwn(adminContract, 'enterpriseIdentity'), hasEnterprise)
      const enterpriseEnv = {
        ADMIN_ORIGIN: 'https://admin.example.test',
        BETTER_AUTH_URL: 'https://admin.example.test',
        ENTERPRISE_SYNC_CONFIG_FILE: 'unavailable.json',
        ENTERPRISE_GRANT_TTL_SECONDS: 600,
        ENTERPRISE_EXPANSION_THRESHOLD: 10,
      }
      assert.equal(moduleRegistry.auth(enterpriseEnv)?.route('/enterprise/start'),
        hasEnterprise && installed.includes('departments') ? 'login' : undefined)
      if (!hasEnterprise) {
        const { enterpriseIdentityNavItems, EnterpriseLogin } = await import('./apps/admin/src/app/modules/enterprise-identity.gen.ts')
        assert.deepEqual(enterpriseIdentityNavItems(), [])
        assert.equal(EnterpriseLogin({ disabled: false }), null)
      } else if (!installed.includes('departments')) {
        // 不提供数据库、锁或凭据。缺少部门模块时应当在读取通讯录和产生副作用之前拒绝同步。
        const { enterpriseStatus, syncEnterprise } = await import('./apps/api/src/features/enterprise-identity/service.ts')
        const { CurrentActor, CurrentRequestContext } = await import('./apps/api/src/shared/request-context.ts')
        const admin = { id: randomUUID(), isSuperAdmin: true, enterpriseManaged: false }
        const denied = await Effect.runPromise(enterpriseStatus().pipe(
          Effect.provideService(CurrentActor, admin),
          Effect.provideService(CurrentRequestContext, {
            user: admin, sessionId: randomUUID(), cookieOnly: true, authMode: 'cookie',
          }),
          Effect.flip,
        ))
        assert.equal(denied.code, 'FORBIDDEN')
        const rejected = await Effect.runPromise(Effect.flip(syncEnterprise(
          randomUUID(), { mode: 'reconcile', trigger: 'timer' }, { active: '', keys: {} },
          () => assert.fail('裁剪部门后不得读取外部通讯录'),
        )))
        assert.equal(rejected.code, 'VALIDATION_ERROR')
        assert.match(rejected.why, /未安装部门模块/)
        const { moduleManifest } = await import('./apps/api/src/features/enterprise-identity/module.ts')
        for (const plugin of moduleManifest.contributes.httpPlugins) {
          await plugin({ route: () => assert.fail('裁剪部门后不得注册企业回调') }, { env: enterpriseEnv })
        }
        const worker = Layer.mergeAll(...moduleManifest.contributes.layers.map(build => build({
          ...enterpriseEnv,
          APP_ROLE: 'worker',
        })))
        const failure = await Effect.runPromise(Effect.flip(Effect.scoped(Layer.build(worker))))
        assert.match(failure.message, /缺少部门模块/)
      }
      console.log(JSON.stringify({
        installed,
        active: moduleRegistry.activeModuleIds,
        approvals: Object.hasOwn(adminContract, 'approvals'),
        approvalActions: Object.keys(ACTIONS).filter(name => name.startsWith('approval:')),
        approvalTasks: createAppHatchetTasks().map(task => task.name).filter(name => name.startsWith('approvals.')),
        inbox: Object.keys(adminContract.notifications),
      }))
    `,
        ],
        { cwd, env: { ...env, NODE_ENV: 'test' }, encoding: 'utf8' },
      ),
    ),
  )
  const optional = (ids: string[]) =>
    ids.filter((id) => Object.hasOwn(moduleDeliverables, id)).sort(compareNames)
  assert.deepEqual(optional(registry.installed), selected)
  const hasApprovals = selected.includes('approvals')
  assert.equal(registry.approvals, hasApprovals)
  assert.equal(registry.approvalActions.length > 0, hasApprovals)
  assert.equal(registry.approvalTasks.includes('approvals.run'), hasApprovals)
  if (!hasApprovals) {
    assert.deepEqual(registry.approvalTasks, [])
  }
  for (const procedure of ['list', 'markRead', 'listNotices', 'markNoticeRead', 'unreadSummary']) {
    assert.ok(registry.inbox.includes(procedure), `消息中心缺少过程 ${procedure}`)
  }
  if (checkActive) {
    assert.deepEqual(optional(registry.active), selected)
  }
  const verifier = yield* tryAsync(() => readFile(join(import.meta.dirname, 'verify-database.ts')))
  yield* trySync(() =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module-typescript',
        '-',
        JSON.stringify(tables),
        JSON.stringify(guardExemptTables(selected)),
      ],
      {
        cwd: join(cwd, 'libs/db'),
        input: verifier,
        stdio: ['pipe', 'inherit', 'inherit'],
      },
    ),
  )
  const scopeTests = without.includes('departments')
    ? [
        // 纯核心和保留导入导出的无部门工程都应能执行种子与迁移回归。
        'libs/db/src/db.test.ts',
        ...(selected.includes('imports')
          ? ['libs/db/src/transfer-jobs.test.ts', 'apps/api/src/features/slices.test.ts']
          : []),
        'apps/api/src/features/users/service.test.ts',
        'apps/api/src/features/roles/service.test.ts',
        'apps/api/src/shared/data-scope/plan.test.ts',
        'apps/api/src/shared/data-scope/sql.test.ts',
        'apps/api/src/shared/tenant-scope.test.ts',
      ]
    : []
  yield* pnpm(
    'test',
    'apps/admin/src/app/modules/module-fallbacks.test.ts',
    ...(enterprise ? ['apps/admin/src/features/system/enterprise-identity/access.test.ts'] : []),
    'apps/api/src/features/dashboard/core.test.ts',
    ...(selected.includes('external') ? ['apps/api/src/http/plugins/external.plugin.test.ts'] : []),
    ...(selected.includes('context-engine') ? ['libs/db/src/context-engine/policy.test.ts'] : []),
    ...(selected.includes('ai')
      ? [
          'apps/api/src/features/dict-health/ai.test.ts',
          'apps/api/src/features/users/ai.test.ts',
          'apps/api/src/features/ai/logic.property.test.ts',
        ]
      : []),
    ...(selected.includes('context-engine')
      ? components.map(
          (id: string) =>
            'apps/api/src/infra/context-engine/' +
            (id === 'csv' ? 'csv' : 'xlsx') +
            '.component.test.ts',
        )
      : []),
    ...scopeTests,
  )
  // check:static 的 check:registry 已执行 gen:check，注册表漂移会使该步骤失败。
  yield* pnpm('--filter', '@verluma/db', 'db:check-migrations')
  yield* pnpm('--filter', '@verluma/db', 'db:check-ddl')
  yield* pnpm('--filter', '@verluma/authz', 'authz:validate')
  yield* pnpm('check:static')
  yield* pnpm('exec', 'node', 'scripts/verify/agent-check.ts', '--guides-only')
  yield* pnpm('--filter', '@verluma/api', 'build')
  assert.equal(existsSync(join(cwd, 'apps/api/dist/printing-check.js')), printing)
  assert.equal(existsSync(join(cwd, 'apps/api/dist/printing')), printing)
  for (const entry of ['server', 'worker', 'migrate', 'seed']) {
    assert.ok(existsSync(join(cwd, 'apps/api/dist', entry + '.js')), `生产入口缺失 ${entry}`)
  }
  for (const pkg of tableModules) {
    const check = join(cwd, 'apps/api/dist', pkg + '-check.js')
    assert.equal(existsSync(check), selected.includes(pkg), check)
    if (selected.includes(pkg)) {
      yield* trySync(() =>
        execFileSync(process.execPath, [check], {
          cwd,
          env: {
            ...env,
            NODE_ENV: 'test',
            ...(pkg === 'csv' ? { VERLUMA_CSV_ASSET_DIR: join(cwd, 'apps/api/dist/csv') } : {}),
          },
          stdio: 'inherit',
        }),
      )
    }
  }
  for (const asset of ['csv-worker.mjs', 'csv.wasm']) {
    assert.equal(existsSync(join(cwd, 'apps/api/dist/csv', asset)), selected.includes('csv'), asset)
  }
  yield* pnpm('--filter', '@verluma/admin', 'build')
  console.log(`通过：装配 ${label}，初始迁移 ${tables.length} 张表`)
  yield* tryAsync(() => rm(cwd, { recursive: true, force: true }))
})

const main = Effect.gen(function* () {
  const { values } = yield* trySync(() =>
    parseArgs({
      options: { 'name-status0': { type: 'string' }, plan: { type: 'boolean' } },
    }),
  )
  const changes = yield* tryAsync(() => readMatrixChanges(values['name-status0']))
  const { scenarios, ...summary } = planTemplateMatrix(changes)
  if (values.plan) {
    console.log(JSON.stringify({ ...summary, scenarios }))
    return
  }
  if (scenarios.length === 0) {
    console.log('变更未涉及模板装配')
    return
  }
  const workspace = yield* Effect.acquireRelease(
    tryAsync(() => mkdtemp(join(tmpdir(), 'verluma-matrix-'))),
    (directory) =>
      tryAsync(() => rm(directory, { recursive: true, force: true })).pipe(Effect.orDie),
  )
  // 每个 Schema 源文件导出的表继承其交付归属，新增模块无需手写场景表名。
  const schemaSources: SchemaSource[] = yield* trySync(() =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { getTableName, isTable } from 'drizzle-orm'
    import { readdir } from 'node:fs/promises'
    const sources = []
    for (const name of await readdir('src/schema')) {
      if (!name.endsWith('.ts') || name.endsWith('.gen.ts') || name === 'index.ts') continue
      const schema = await import('./src/schema/' + encodeURIComponent(name))
      const tables = Object.values(schema).filter(isTable).map(getTableName)
      if (tables.length) sources.push({ file: 'libs/db/src/schema/' + name, tables })
    }
    console.log(JSON.stringify(sources))
  `,
        ],
        { cwd: join(root, 'libs/db'), encoding: 'utf8' },
      ),
    ),
  )
  for (const scenario of scenarios) {
    // 每组独占临时工作区，释放依赖和构建产物后再验证下一组。
    yield* verify(workspace, scenario, schemaSources, summary.mode === 'affected')
  }
  console.log(`裁剪矩阵 ${scenarios.length}/${scenarios.length} 通过`)
})

await runScript(Effect.scoped(main))
