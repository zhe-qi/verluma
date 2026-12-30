import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { beforeAll, expect, it } from 'vitest'

import { readDomainIndex } from '@verluma/registry-plugin'

import { checkDocumentLinks, checkRootGuide } from '../agent/check.ts'
import { projectedFiles, projectTemplateFile } from '../dev/template-project.ts'
import { trustReport } from '../dev/toolchain.ts'
import { readUnitSummary } from '../verify/verify-report.ts'
import { plan as planVerification } from '../verify/verify.ts'
import { planTemplateMatrix, selectTemplateFiles } from './modules.mjs'
import { selectScopeTests } from './test-scopes.mjs'

const root = resolve(import.meta.dirname, '../..')
function run(script, ...args) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        script === 'agent-eval' ? 'scripts/agent/eval.ts' : `scripts/${script}/${script}.ts`,
        ...args,
        '--json',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    ),
  )
}
// 规划用例共用本批只读源码索引，参数解析、Git、解释和报告仍走真实 CLI。
let domainIndex
beforeAll(async () => {
  domainIndex = await readDomainIndex(root)
})
const plan = (...files) =>
  planVerification(
    files.map((path) => ({ path, status: 'M' })),
    domainIndex,
  )

it('定向验证只扫描一次依赖图，全量检查由静态任务图负责', () => {
  const files = [
    'apps/api/src/features/users/service.ts',
    'apps/admin/src/features/system/users/index.tsx',
    'libs/runtime/src/wide-event.ts',
  ]
  for (const file of files) {
    expect(plan(file).steps).toContainEqual(['arch'])
  }
  expect(plan(...files).steps.filter(([cmd]) => cmd === 'arch')).toHaveLength(1)
  const full = plan(...files, 'pnpm-lock.yaml').steps
  expect(full).toContainEqual(['check:static'])
  expect(full).not.toContainEqual(['arch'])
  expect(plan('docs/testing.md').steps).not.toContainEqual(['arch'])
  expect(plan('scripts/verify/arch.ts').steps).toContainEqual([
    'test',
    'scripts/verify/arch.test.mjs',
  ])
})

it('快速验证保留管理台类型和 lint，混合改动与 CI 保留界面测试', () => {
  const page = 'apps/admin/src/features/system/users/index.tsx'
  const button = 'apps/admin/src/components/ui/button.tsx'
  const quick = run('verify', '--quick', '--explain', page, button)
  expect(quick.steps.flat()).toEqual(expect.arrayContaining(['check:admin:types', 'lint']))
  expect(quick.steps.flat()).not.toContain('test:browser')
  expect(quick.steps.flat()).not.toContain('test:e2e')
  expect(quick.explanations[0].e2e).toEqual([])
  expect(quick.explanations[0].rerun).toContain('--quick')
  expect(run('verify', '--quick', '--plan', page, 'AGENTS.md').steps.flat()).toContain('test:e2e')
  const ci = planVerification([{ path: button, status: 'M' }], domainIndex, {
    local: false,
    quick: true,
  })
  expect(ci.steps.flat()).toContain('test:browser')
})

it('根指引校验显式根脚本并允许子包命令', () => {
  const guide = '`pnpm run gen:check` 和 `pnpm --filter app build`\r\n'
  expect(() => checkRootGuide(guide.repeat(150), { 'gen:check': 'gen' })).not.toThrow()
  expect(() => checkRootGuide('`pnpm run verify --changed`', {})).toThrow(/根脚本 verify/)
})

it.each(['', 'guide.md'])('检查章节链接 %s#heading，忽略代码示例中的标题', async (prefix) => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-links-'))
  const file = join(dir, 'guide.md')
  try {
    await writeFile(
      file,
      '# 本地 验证\n[步骤](' + prefix + '#' + encodeURIComponent('本地-验证') + ')',
    )
    expect(() => checkDocumentLinks(file)).not.toThrow()
    await writeFile(file, '```md\n# Missing\n```\n[失效](' + prefix + '#missing)')
    expect(() => checkDocumentLinks(file)).toThrow(/引用不存在的章节/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('章节标题去掉分隔符后保留两侧空格对应的两个连字符', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-anchor-'))
  const file = join(dir, 'guide.mdx')
  try {
    const heading = '### 精简 Docker / 外部基础设施\n'
    await writeFile(file, heading + '[查看](#精简-docker--外部基础设施)')
    expect(() => checkDocumentLinks(file)).not.toThrow()
    await writeFile(file, heading + '[查看](#精简-docker-外部基础设施)')
    expect(() => checkDocumentLinks(file)).toThrow(/引用不存在的章节/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('文档站检查首页、跨页章节和卡片路由，忽略围栏内的示例链接', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-mdx-'))
  const file = join(dir, 'docs/index.mdx')
  try {
    await Promise.all([mkdir(join(dir, 'docs')), mkdir(join(dir, 'blog'))])
    await writeFile(join(dir, 'docs/start.mdx'), '# 开发环境')
    await writeFile(join(dir, 'blog/post.mdx'), '# 新版')
    await writeFile(
      file,
      [
        '## 轻量启动',
        '[首页](/docs#轻量启动)',
        '[本页](#轻量启动)',
        '[开始](/docs/start?from=index#开发环境)',
        '[外站](https://zheqi.mom.example/docs/missing)',
        '<Card href="/blog/post" />',
        '```md\n[示例](/docs/missing)\n```',
      ].join('\n'),
    )
    expect(() => checkDocumentLinks(file, dir)).not.toThrow()
    await writeFile(file, '[缺少页面](/docs/missing)')
    expect(() => checkDocumentLinks(file, dir)).toThrow(/引用不存在的 .*missing/)
    await writeFile(file, '[缺少章节](/docs/start#missing)')
    expect(() => checkDocumentLinks(file, dir)).toThrow(/引用不存在的章节/)
    await writeFile(file, '[手册](https://zheqi.mom/docs/start#missing)')
    expect(() => checkDocumentLinks(file, dir)).toThrow(/引用不存在的章节/)
    // 派生工程不包含文档站。
    expect(() => checkDocumentLinks(file)).not.toThrow()
    await writeFile(file, '<Card href="/blog/missing" />')
    expect(() => checkDocumentLinks(file, dir)).toThrow(/引用不存在的 .*missing/)
    await writeFile(file, '<img src="./missing-banner.jpg" alt="项目横幅" />')
    expect(() => checkDocumentLinks(file)).toThrow(/missing-banner\.jpg/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('按文件解释交付、夹具和实际验证计划，解释模式不会执行检查', () => {
  const files = [
    'apps/api/src/features/users/ai.ts',
    'apps/api/src/features/ai/service.test.ts',
    'apps/api/src/shared/notice-visibility.ts',
    'apps/admin/src/features/system/dicts/index.tsx',
    'apps/admin/src/features/system/notices/notice-form-dialog.tsx',
    'apps/admin/src/features/system/notifications/notification-bell.tsx',
    'apps/admin/src/routeTree.gen.ts',
    'docs/ai-workflow.md',
  ]
  const report = run('verify', '--explain', '--scripts', ...files)
  expect(report).toMatchObject({
    status: 'planned',
    completed: 0,
    executions: [],
    unitResults: null,
  })
  expect(report.steps).toEqual(run('verify', '--plan', '--scripts', ...files).steps)
  const [user, ai, visibility, dicts, notices, notifications, routes, guide] = report.explanations
  expect(user).toMatchObject({
    domains: ['ai', 'users'],
    delivery: { owners: ['ai'] },
    rerun: ['pnpm', 'verify', '--scripts', files[0]],
  })
  expect(ai.delivery).toMatchObject({
    fixtures: ['departments', 'exports'],
    required: ['ai', 'departments', 'exports', 'imports'],
  })
  expect(visibility.unitScope).toBe('scoped')
  expect(visibility.extraTests).toContain('apps/api/src/features/notices/notices-inbox.test.ts')
  expect(dicts.e2e).toEqual(
    expect.arrayContaining([
      'e2e/dict-item-interactions.spec.ts',
      'e2e/dict-type-keyboard.spec.ts',
    ]),
  )
  expect(notices.e2e).toContain('e2e/notice-rich-text.spec.ts')
  expect(notifications.e2e).toContain('e2e/notification-inbox.spec.ts')
  expect(routes.generatedWithSource).toBe(true)
  expect(routes.rerun).toContain(files[0])
  expect(routes.delivery.kind).toBe('routes')
  expect(guide.delivery.projected).toBe(true)
})

it('真实依赖对照只读，不改变执行计划或把未记录测试列为漏项', () => {
  const path = 'apps/api/src/features/imports/logic.ts'
  const result = run('verify', path, '--compare-tests')
  expect(result).toMatchObject({
    status: 'planned',
    completed: 0,
    executions: [],
    unitResults: null,
  })
  expect(result.steps).toEqual(plan(path).steps)
  expect(result.extraTests).toContain('apps/api/src/features/imports/service.test.ts')
  const { discovered, planned, recorded, static: related } = result.comparison
  expect(discovered).toBeGreaterThan(planned)
  const files = result.steps.find(([command]) => command === 'test').slice(1)
  expect(files).toEqual([
    'apps/api/src/features/imports/logic.property.test.ts',
    'apps/api/src/features/imports/logic.test.ts',
    'apps/api/src/features/imports/service.test.ts',
    'apps/api/src/features/system-closed-loop.test.ts',
  ])
  expect(planned).toBe(files.length)
  expect(related.comparableInPlan).toBeGreaterThan(0)
  expect(related.matches).toBeGreaterThan(0)
  expect(related.onlyInPlan).not.toContain('apps/api/src/features/imports/logic.test.ts')
  for (const source of [recorded, related]) {
    expect(source.unconditional + source.matches).toBeLessThanOrEqual(discovered)
    expect(source.comparableInPlan).toBeLessThanOrEqual(planned)
    expect(source.comparableInPlan).toBe(
      source.matches - source.outsidePlan.length + source.onlyInPlan.length,
    )
    expect(source.outsidePlan).not.toContain('apps/api/src/features/imports/service.test.ts')
  }
  expect(run('verify', 'docs/security.md', '--compare-tests').comparison).toBeNull()
})

it('本地和 PR 单独改动业务代码时，均选中目录或逻辑层之外的实际消费者', () => {
  const cases = [
    ['exports/tasks', 'http/app', 'features/slices'],
    ['exports/service', 'http/app', 'features/slices'],
    ['users/service', 'features/slices', 'features/roles/service', 'features/system-closed-loop'],
    ['notices/service', 'features/notifications/notice-visibility'],
    ['params/logic', 'features/params/service'],
    ['departments/repo', 'features/slices'],
    ['resources/router', 'features/slices'],
    ['imports/service', 'features/slices'],
    ['notifications/service', 'features/notices/notices-inbox', 'features/approvals/adapters'],
    ['users/provisioning', 'features/imports/service'],
    ['users/queries', 'features/proposals/service'],
    ['proposals/service', 'http/plugins/external.plugin', 'features/exports/ai'],
    ['imports/logic', 'features/system-closed-loop'],
  ]
  const paths = cases.map(([module]) => 'apps/api/src/features/' + module + '.ts')
  const report = run('verify', '--explain', ...paths)
  for (const [i, path] of paths.entries()) {
    const consumers = cases[i].slice(1).map((file) => 'apps/api/src/' + file + '.test.ts')
    expect.soft(report.explanations[i].extraTests, path).toEqual(expect.arrayContaining(consumers))
    expect.soft(plan(path).steps.flat(), path).toEqual(expect.arrayContaining(consumers))
    expect
      .soft(selectScopeTests(consumers, planTemplateMatrix([path]).testScopes), path)
      .toEqual(consumers)
  }
})

it('补选业务回归不改变夹具交付，也不扩大无关纯逻辑的测试范围', () => {
  const tests = [
    'apps/api/src/features/roles/service.test.ts',
    'apps/api/src/features/notifications/notice-visibility.test.ts',
    'apps/api/src/features/params/service.test.ts',
  ]
  const loop = 'apps/api/src/features/system-closed-loop.test.ts'
  expect(selectTemplateFiles([...tests, loop], new Set())).toEqual(tests)
  const logic = plan('apps/api/src/features/users/logic.ts')
  expect(logic.steps.find(([cmd]) => cmd === 'test')).toEqual([
    'test',
    'apps/api/src/features/users/logic.property.test.ts',
    'apps/api/src/features/users/logic.test.ts',
  ])
})

it('表格适配器和助手状态变化时，本地与 PR 都覆盖直接调用者', () => {
  const cases = [
    [
      'apps/api/src/infra/spreadsheet.ts',
      'apps/api/src/features/imports/service.test.ts',
      'apps/api/src/features/exports/service.test.ts',
    ],
    ['apps/admin/src/stores/ai-assistant-store.ts', 'apps/admin/src/features/ai/assistant.test.ts'],
  ]
  for (const [source, ...tests] of cases) {
    expect.soft(plan(source).steps.flat(), source).toEqual(expect.arrayContaining(tests))
    expect
      .soft(selectScopeTests(tests, planTemplateMatrix([source]).testScopes), source)
      .toEqual(tests)
  }
})

it('Go、Rust 和协议变更在本地和 PR 均复跑适配器与业务闭环', () => {
  const tests = [
    'apps/api/src/infra/spreadsheet.test.ts',
    'apps/api/src/features/imports/service.test.ts',
    'apps/api/src/features/exports/service.test.ts',
    'apps/api/src/features/system-closed-loop.test.ts',
  ]
  const go = [
    'libs/excelize/go/go.mod',
    'libs/excelize/go/go.sum',
    'libs/excelize/go/internal/read.go',
    'libs/excelize/scripts/build.mjs',
  ]
  const csv = [
    'libs/csv/rust/Cargo.lock',
    'libs/csv/rust/src/lib.rs',
    'libs/csv/scripts/build.mjs',
    ...['worker', 'wasm', 'frame', 'types', 'protocol'].map(
      (name) => 'libs/csv/src/' + name + '.ts',
    ),
  ]
  for (const path of go) {
    expect(plan(path).steps[0]).toEqual(['--filter', '@verluma/excelize', 'test'])
  }
  for (const path of csv) {
    expect(plan(path).steps.slice(0, 2)).toEqual([
      ['exec', 'cargo', 'test', '--locked', '--manifest-path', 'libs/csv/rust/Cargo.toml'],
      ['--filter', '@verluma/csv', 'build'],
    ])
  }
  for (const path of [...go, ...csv, 'libs/excelize/src/protocol.ts']) {
    expect(plan(path).steps.flat()).toEqual(expect.arrayContaining(tests))
    expect(selectScopeTests(tests, planTemplateMatrix([path]).testScopes)).toEqual(tests)
  }
})

it('可选模块表定义变更时，本地与 PR 都对照真实迁移和注释', () => {
  const db = 'libs/db/src/db.test.ts'
  const transfer = 'libs/db/src/transfer-jobs.test.ts'
  for (const module of ['ai', 'approvals', 'imports', 'exports']) {
    const file = 'libs/db/src/schema/' + module + '.ts'
    expect(plan(file).steps.flat()).toContain(db)
    expect(selectScopeTests([db, transfer], planTemplateMatrix([file]).testScopes)).toEqual(
      ['imports', 'exports'].includes(module) ? [db, transfer] : [db],
    )
  }
  expect(
    selectScopeTests([db, transfer], planTemplateMatrix(['libs/db/src/seed.ts']).testScopes),
  ).toEqual([db])
})

it('独立选择登录动效、公开字典组件及浏览器配置对应的测试', () => {
  const dict = 'apps/admin/src/mcp-apps/public-dict/'
  const result = run(
    'verify',
    '--explain',
    'apps/admin/src/features/auth/sign-in/index.tsx',
    'apps/admin/src/features/auth/auth-layout.css',
    dict + 'host.ts',
    dict + 'public-dict.tsx',
    'apps/admin/vitest.browser.config.ts',
  )
  for (const entry of result.explanations.slice(0, 2)) {
    expect.soft(entry.e2e, entry.path).toContain('e2e/sign-in-motion.spec.ts')
    expect.soft(entry.e2e, entry.path).not.toContain('e2e/auth.setup.spec.ts')
  }
  for (const entry of result.explanations.slice(2)) {
    expect.soft(entry.checks, entry.path).toContain('test:browser')
    expect.soft(entry.unitScope, entry.path).toBe('none')
  }
  expect(plan(dict + 'host.ts').steps.flat()).toContain(
    'src/mcp-apps/public-dict/public-dict.browser.test.ts',
  )
  expect(result.steps).toContainEqual(['--filter', '@verluma/admin', 'test:browser'])
})

it('跨领域的设置、复验和导航改动保留专用浏览器用例', () => {
  expect(plan('apps/admin/src/stores/ai-assistant-store.ts').steps.flat()).toEqual(
    expect.arrayContaining([
      'apps/admin/src/features/ai/assistant.test.ts',
      'src/features/ai/assistant-layout.browser.test.tsx',
      'e2e/ai-assistant.spec.ts',
    ]),
  )
  expect(plan('apps/admin/src/features/system/audit-logs/index.tsx').steps.flat()).toEqual(
    expect.arrayContaining(['e2e/detail-navigation.spec.ts', 'e2e/list-navigation.spec.ts']),
  )
  const dialog = 'apps/admin/src/features/settings/two-factor-dialogs.tsx'
  const store = 'apps/admin/src/stores/auth-store.ts'
  const stepUp = 'src/features/auth/step-up-dialog.browser.test.tsx'
  expect(plan(dialog).steps.flat()).toContain(stepUp)
  expect(plan(store).steps.flat()).toContain(stepUp)
  const result = plan(dialog, store)
  expect(result.steps.flat().filter((file) => file === stepUp)).toHaveLength(1)
  expect(result.steps.flat()).toEqual(
    expect.arrayContaining([
      'src/features/settings/settings-modal.browser.test.tsx',
      'e2e/settings.spec.ts',
    ]),
  )
  expect(
    plan(
      'apps/admin/src/components/editor-dialog.tsx',
      'apps/admin/src/hooks/use-row-highlight.ts',
      'apps/admin/src/hooks/use-linked-detail-drawer.ts',
    ).steps.flat(),
  ).toEqual(
    expect.arrayContaining([
      'e2e/editor-dialog.spec.ts',
      'e2e/list-navigation.spec.ts',
      'e2e/detail-navigation.spec.ts',
    ]),
  )
})

it('服务缺少同目录专测时保留领域选测并提示复核', () => {
  const report = plan('apps/api/src/features/notices/service.ts')
  expect(report.notes.join('\n')).toContain('apps/api/src/features/notices/service.test.ts')
  expect(report.steps.flat()).toContain('apps/api/src/features/notices/publish-errors.test.ts')
  expect(plan('apps/api/src/features/users/service.ts').notes.join('\n')).not.toContain('服务测试')
})

it('无效参数、路径或基线在 stdout 留下可解析的失败阶段', () => {
  for (const [phase, ...args] of [
    ['arguments', '--unknown'],
    ['paths', '../package.json'],
    ['git', '--changed', '--base', 'bad..ref..invalid'],
  ]) {
    const result = spawnSync(process.execPath, ['scripts/verify/verify.ts', '--json', ...args], {
      cwd: root,
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'failed',
      phase,
      completed: 0,
      executions: [],
    })
    expect(result.stderr).toMatch(phase === 'paths' ? /无效项目文件/ : /\S/)
  }
})

it('Vitest 和任务缓存只认专用测试配置，连接开发服务时在启动前报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-test-env-'))
  try {
    await mkdir(join(dir, 'scripts/dev'), { recursive: true })
    await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction')
    const files = ['package.json', 'vite.config.ts', 'vitest.config.ts', 'scripts/dev/test-env.ts']
    await Promise.all(files.map((file) => copyFile(join(root, file), join(dir, file))))
    await writeFile(
      join(dir, '.env'),
      'DATABASE_URL=postgres://app:secret@localhost/dev\nVERLUMA_TEST_POSTGRES_URL=postgres://localhost/dev',
    )
    await writeFile(
      join(dir, '.env.local'),
      'REDIS_URL=redis://localhost\nVERLUMA_TEST_REDIS_URL=redis://localhost',
    )
    await writeFile(join(dir, '.env.test'), 'VERLUMA_PILOT_LOAD=1')
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(VERLUMA_|DATABASE_|REDIS_|PGPORT)/.test(key),
      ),
    )
    const probe = (overrides = {}) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
            import config from './vitest.config.ts'
            import vite from './vite.config.ts'
            try {
              const { env } = config({ mode: 'test' }).test
              console.log(JSON.stringify({ env, cached: vite.run.tasks['check:graph'].cache !== false }))
            } catch (error) {
              console.log(JSON.stringify({ error: error.message }))
            }
          `,
          ],
          { cwd: dir, env: { ...env, ...overrides }, stdio: 'pipe', encoding: 'utf8' },
        ),
      )
    expect(probe()).toEqual({ env: {}, cached: true })
    for (const vars of [
      { VERLUMA_PROPOSAL_TEST_DATABASE_URL: 'postgres://localhost/proposal_test' },
      { VERLUMA_PILOT_LOAD: '1' },
    ]) {
      expect(probe(vars)).toEqual({ env: vars, cached: false })
    }
    await writeFile(
      join(dir, '.env.test.local'),
      'VERLUMA_AUTH_TEST_REDIS_URL=redis://[::1]:6379/0',
    )
    expect(probe().error).toMatch(/VERLUMA_AUTH_TEST_REDIS_URL.*REDIS_URL/)
    const vars = { VERLUMA_AUTH_TEST_REDIS_URL: 'redis://localhost/1' }
    expect(probe(vars)).toEqual({ env: vars, cached: false })
    expect(probe({ VERLUMA_AUTH_TEST_REDIS_URL: '' }).cached).toBe(true)
    const { error } = probe({
      ...vars,
      DATABASE_URL: 'postgres://localhost/other',
      VERLUMA_TEST_POSTGRES_URL: 'postgresql://owner:hidden@127.0.0.1:5432/%64ev?sslmode=disable',
    })
    expect(error).toMatch(/VERLUMA_TEST_POSTGRES_URL.*DATABASE_URL/)
    expect(error).not.toMatch(/secret|hidden|:\/\/|localhost/)
    await writeFile(
      join(dir, '.env.development.local'),
      'DATABASE_MIGRATE_URL=postgres://db.invalid/migrate',
    )
    expect(
      probe({ ...vars, VERLUMA_AI_TEST_DATABASE_URL: 'postgres://DB.invalid.:5432/migrate' }).error,
    ).toMatch(/VERLUMA_AI_TEST_DATABASE_URL.*DATABASE_MIGRATE_URL/)
    for (const address of [
      'postgres://localhost',
      'postgres://localhost/test?dbname=dev',
      'invalid',
    ]) {
      expect(probe({ ...vars, VERLUMA_TEST_IMPORT_DATABASE_URL: address }).error).toMatch(
        /VERLUMA_TEST_IMPORT_DATABASE_URL.*无法确定/,
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('复跑清单包括加载失败的文件，环境线索只给出跳过文件中的变量名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-unit-report-'))
  const file = join(dir, 'report.json')
  const skipped = 'apps/api/src/features/approvals/engine.integration.test.ts'
  const proposal = 'apps/api/src/features/exports/ai.test.ts'
  try {
    expect(readUnitSummary(file)).toBeNull()
    await writeFile(
      file,
      JSON.stringify({
        numPassedTests: 0,
        numFailedTests: 1,
        numPendingTests: 2,
        numTodoTests: 1,
        testResults: [
          {
            name: join(root, 'todo.test.ts'),
            status: 'passed',
            assertionResults: [{ status: 'todo' }],
          },
          {
            name: join(root, proposal),
            status: 'passed',
            assertionResults: [{ status: 'skipped' }],
          },
          { name: join(root, 'load.test.ts'), status: 'failed', assertionResults: [] },
          {
            name: join(root, 'unit.test.ts'),
            status: 'failed',
            assertionResults: [{ status: 'failed', failureMessages: ['sensitive detail'] }],
          },
          {
            name: join(root, skipped),
            status: 'passed',
            assertionResults: [{ status: 'pending' }],
          },
        ],
      }),
    )
    expect(readUnitSummary(file)).toEqual({
      files: 5,
      passed: 0,
      failed: 1,
      skipped: 2,
      todo: 1,
      todoFiles: ['todo.test.ts'],
      failedFiles: ['load.test.ts', 'unit.test.ts'],
      skippedFiles: [proposal, skipped],
      environmentHints: [
        { file: proposal, variables: ['VERLUMA_PROPOSAL_TEST_DATABASE_URL'] },
        {
          file: skipped,
          variables: ['VERLUMA_TEST_APPROVAL_DATABASE_URL', 'VERLUMA_TEST_APPROVAL_HATCHET_TOKEN'],
        },
      ],
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('工具链报告核对精确版本，只保留依赖来源主机', () => {
  const report = run('context', '--toolchain')
  expect(report.node).toBe(process.version)
  expect(report.lockSha256).toMatch(/^[a-f0-9]{64}$/)
  expect(report.tools.typescript.name).toBe('typescript')
  expect(
    trustReport(
      ['@scope/pkg@1.0.0', '@scope/pkg@1.1.0'],
      [
        {
          optionalDependencies: {
            pkg: {
              from: '@scope/pkg',
              version: '1.0.0',
              resolved: 'https://user:secret@registry.example/path?t=secret',
            },
          },
        },
      ],
    ),
  ).toEqual([
    { spec: '@scope/pkg@1.0.0', locked: true, hosts: ['registry.example'] },
    { spec: '@scope/pkg@1.1.0', locked: false, hosts: [] },
  ])
})

it('相同模块清单再次投影时，已交付的内容逐字节不变', () => {
  for (const path of [...projectedFiles, 'pnpm-workspace.yaml']) {
    const original = readFileSync(join(root, path))
    for (const ids of [
      [],
      ['ai'],
      ['approvals'],
      ['imports', 'exports'],
      ['ai', 'approvals', 'departments', 'exports', 'imports', 'ops'],
    ]) {
      const selected = new Set(ids)
      const first = projectTemplateFile(path, original, selected)
      expect(projectTemplateFile(path, first, selected).equals(first)).toBe(true)
      const checkout = Buffer.from(original.toString().replaceAll(/\r?\n/g, '\r\n'))
      expect(projectTemplateFile(path, checkout, selected)).toEqual(first)
    }
  }
})

it('领域索引包含权限、真实测试与共用任务中心，支持路由键', () => {
  const users = run('context', 'users')
  expect(users.permissions).toContain('user:write')
  expect(users.tests).toContain('apps/api/src/features/users/service.test.ts')
  expect(users.extraTests).toContain('apps/api/src/features/crud-query-cost.test.ts')
  expect(users.extraTests).toContain('apps/api/src/features/roles/service.test.ts')
  expect(users.guides).toContain('apps/admin/AGENTS.md')
  expect(users.skills).toContain('optimize-query')
  expect(users.versions.node).toBe(process.version)
  const index = run('context')
  expect(index.find((entry) => entry.id === 'imports').frontend).toContain(
    'apps/admin/src/features/system/exports',
  )
  expect(run('context', 'auditLogs').domain).toBe('audit-logs')
  expect(() => run('context', 'missing-domain')).toThrow(/未找到该领域/)
})

it('计划按纯逻辑、契约和前端入口选择测试，文档变更仅运行指引检查', () => {
  expect(run('verify', '--plan', 'docs/ai-workflow.md')).toMatchObject({
    steps: [['exec', 'node', 'scripts/agent/check.ts', '--guides-only']],
    completed: 0,
    status: 'planned',
  })
  const logic = plan('apps/api/src/features/params/logic.ts')
  expect(logic.steps).toContainEqual([
    'test',
    'apps/api/src/features/params/logic.property.test.ts',
    'apps/api/src/features/params/logic.test.ts',
    'apps/api/src/features/params/service.test.ts',
  ])
  const permissions = plan('libs/contract/src/domains/users/permissions.ts')
  expect(permissions.steps.flat()).toEqual(
    expect.arrayContaining([
      'authz:validate',
      'libs/contract/src/contracts.test.ts',
      'apps/api/src/contract-consistency.test.ts',
      'apps/api/src/features/users/service.test.ts',
    ]),
  )
  expect(plan('apps/admin/src/features/system/users/index.tsx').steps.flat()).toEqual(
    expect.arrayContaining(['e2e/smoke.spec.ts', 'e2e/user-email.spec.ts']),
  )
  const page = plan('apps/admin/src/features/system/roles/index.tsx')
  expect(page.steps.flat()).toContain('e2e/roles.spec.ts')
  expect(() => run('verify', '--plan', 'apps')).toThrow(/无效项目文件/)
})

it('合并路径时保留独立验证，未归属的代码回退全量，升级与改名各有专测', () => {
  const health = 'libs/runtime/src/health.ts'
  const users = 'apps/api/src/features/users/logic.ts'
  for (const files of [
    [health, users],
    [users, health],
  ]) {
    expect(plan(...files).steps.find(([cmd]) => cmd === 'test')).toEqual(
      expect.arrayContaining([
        'libs/runtime/src/health.test.ts',
        'apps/api/src/features/users/logic.test.ts',
      ]),
    )
  }
  const unknown = plan(users, 'apps/api/src/server.ts')
  expect(unknown.steps).toContainEqual(['test'])
  expect(unknown.fallbackPaths).toEqual(['apps/api/src/server.ts'])
  const tooling = plan(
    'scripts/upgrade/upgrade-patch.ts',
    'scripts/codegen/rename.ts',
    'scripts/splinter.sql',
    'scripts/context/operation-context.ts',
    'scripts/verify/compare-tests.ts',
  )
  expect(tooling.steps.flat()).toEqual(
    expect.arrayContaining([
      'scripts/template/upgrade.test.mjs',
      'scripts/template/verluma.test.mjs',
      'scripts/template/splinter.test.mjs',
      'scripts/template/operation-context.test.mjs',
      'scripts/template/direct-tests.test.mjs',
    ]),
  )
  const service = plan('apps/api/src/features/users/service.ts')
  expect(service.steps).toContainEqual([
    'exec',
    'node',
    'scripts/agent/check.ts',
    '--operations-only',
  ])
  expect(plan('apps/api/src/features/imports/repo.ts').steps.flat()).toContain(
    'scripts/template/state-transitions.test.mjs',
  )
  const userRepo = plan('apps/api/src/features/users/repo.ts')
  expect(userRepo.steps.flat()).toContain('apps/api/src/features/crud-query-cost.test.ts')
})

it('变更计划读取暂存、工作区、删除和未跟踪文件，不受空格影响', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'verluma-verify-plan-'))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const preview = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(root, 'scripts/verify/verify.ts'), '--changed', '--plan', '--json'],
        { cwd, encoding: 'utf8' },
      ),
    )
  try {
    git('init', '-q')
    await writeFile(join(cwd, 'remove.md'), 'old')
    await writeFile(join(cwd, 'edit.md'), 'old')
    git('add', '.')
    expect(preview().changes.map((change) => change.status)).toEqual(['A', 'A'])
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'baseline',
    )
    expect(preview().steps).toEqual([])
    await rm(join(cwd, 'remove.md'))
    await writeFile(join(cwd, 'edit.md'), 'staged')
    git('add', 'edit.md')
    await writeFile(join(cwd, 'edit.md'), 'final')
    await writeFile(join(cwd, 'new file.md'), 'new')
    expect(preview().changes).toEqual([
      { path: 'edit.md', status: 'M' },
      { path: 'new file.md', status: 'A' },
      { path: 'remove.md', status: 'D' },
    ])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it('跨领域 AI 扩展与装配变更不能只检查业务目录', () => {
  const contribution = 'apps/api/src/features/users/ai.repo.ts'
  const ai = plan(contribution)
  expect(ai.domains).toEqual(expect.arrayContaining(['ai', 'users']))
  const suite = 'apps/api/src/features/ai/service.test.ts'
  expect(ai.steps.flat()).toContain(suite)
  for (const other of [
    'apps/admin/src/features/ai/approval.ts',
    'apps/api/src/features/ai/logic.ts',
  ]) {
    expect(plan(contribution, other).steps.flat()).toContain(suite)
  }
  const manifest = plan('apps/api/src/features/ai/module.ts')
  expect(manifest.steps.flat()).toEqual(
    expect.arrayContaining(['gen:check', 'authz:validate', 'apps/api/src/features/slices.test.ts']),
  )
  expect(manifest.steps.flat()).not.toContain('template:check')
  const assembly = plan('scripts/template/modules.mjs')
  expect(assembly.steps.flat()).toContain('template:check')
  expect(assembly.steps.flat()).not.toContain('scripts/template/verify-matrix.ts')
})

it('业务源文件随附的生成产物保留校验，不扩大到全仓测试', () => {
  const source = 'apps/api/src/features/approvals/module.ts'
  const generated = 'libs/contract/src/domains.gen.ts'
  const result = plan(
    source,
    generated,
    'apps/api/src/composition/routers.gen.ts',
    'libs/db/src/schema/schema.gen.ts',
    'apps/admin/src/app/modules/approvals.gen.ts',
    'apps/admin/src/routeTree.gen.ts',
  )
  expect(result.fallbackPaths).toEqual([])
  expect(result.steps.flat()).toEqual(
    expect.arrayContaining([
      'check:static',
      'db:check-ddl',
      'authz:validate',
      'libs/contract/src/contracts.test.ts',
    ]),
  )
  expect(result.steps).not.toContainEqual(['test'])
  expect(result.steps.flat()).not.toContain('test:browser')
  expect(result.steps.flat()).not.toContain('template:check')
  const remote = planVerification(
    [source, 'apps/admin/src/app/modules/approvals.gen.ts'].map((path) => ({ path, status: 'M' })),
    domainIndex,
    { local: false },
  )
  expect(remote.steps.flat()).toContain('test:browser')
  expect(plan(generated).fallbackPaths).toContain(generated)
  expect(plan(source, 'libs/contract/src/unknown.gen.ts').fallbackPaths).toContain(
    'libs/contract/src/unknown.gen.ts',
  )
  expect(
    planVerification(
      [
        { path: source, status: 'M' },
        { path: generated, status: 'D' },
      ],
      domainIndex,
    ).fallbackPaths,
  ).toContain(generated)
})

it('裁剪技能、指引和包依赖时保留开发工具和非 catalog 配置', async () => {
  const selected = new Set()
  const project = async (file) =>
    projectTemplateFile(file, await readFile(join(root, file)), selected).toString()
  expect(
    selectTemplateFiles(
      ['.agents/skills/extend-ai-capability/SKILL.md', '.agents/skills/debug-runtime/SKILL.md'],
      selected,
    ),
  ).toEqual(['.agents/skills/debug-runtime/SKILL.md'])
  expect(await project('docs/ai-workflow.md')).not.toMatch(/extend-ai-capability|pnpm ai:eval/)
  expect(await project('README.md')).not.toContain('**AI 助手**')
  const scripts = JSON.parse(await project('package.json')).scripts
  checkRootGuide(await project('AGENTS.md'), scripts)
  expect(await project('README.md')).toContain('### 选择性采纳上游修复')
  expect(scripts['agent:eval']).toBeTruthy()
  expect(scripts['trial:pg']).toBeUndefined()
  expect(scripts['ai:eval']).toBeUndefined()
  expect(JSON.parse(await project('apps/admin/package.json')).dependencies).not.toHaveProperty(
    '@xyflow/react',
  )
  const api = JSON.parse(await project('apps/api/package.json')).dependencies
  expect(api).not.toHaveProperty('@better-auth/mcp')
  expect(api).not.toHaveProperty('@better-auth/oauth-provider')
  expect(JSON.parse(await project('apps/admin/package.json')).dependencies).not.toHaveProperty(
    '@better-auth/oauth-provider',
  )
  expect(await project('apps/admin/messages/zh-CN.json')).not.toContain('oauth_title')
  const workspace = await readFile(join(root, 'pnpm-workspace.yaml'))
  expect(projectTemplateFile('pnpm-workspace.yaml', workspace, selected).toString()).not.toMatch(
    /@better-auth\/(?:mcp|oauth-provider)/,
  )
  expect(
    projectTemplateFile('pnpm-workspace.yaml', workspace, new Set(['external'])).toString(),
  ).toContain('@better-auth/mcp')
  expect(projectTemplateFile('pnpm-workspace.yaml', workspace, selected).toString()).not.toContain(
    '@vercel/oidc@',
  )
  expect(
    projectTemplateFile('pnpm-workspace.yaml', workspace, new Set(['ai'])).toString(),
  ).toContain('@vercel/oidc@')
  const yaml = 'catalog:\n  ai: 1\noverrides:\n  ai: 2\n'
  expect(projectTemplateFile('pnpm-workspace.yaml', Buffer.from(yaml), selected).toString()).toBe(
    'catalog:\noverrides:\n  ai: 2\n',
  )
})

it('任务评测区分人工干预、未知用量和缺失任务，拒绝无证据结果', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-agent-eval-'))
  const file = join(dir, 'runs.json')
  try {
    const row = {
      task: 'filter',
      passed: true,
      attempts: 1,
      tokens: null,
      interventions: 0,
      misses: [],
      evidence: '回归通过',
    }
    await writeFile(
      file,
      JSON.stringify([row, { ...row, task: 'scope', interventions: 1, tokens: 120 }]),
    )
    expect(run('agent-eval', '--report', file)).toMatchObject({
      runs: 2,
      passRate: 1,
      firstPassRate: 0.5,
      meanTokens: 120,
      missingTasks: ['crud', 'job', 'slim', 'role-cap', 'notice-push', 'site-name', 'printing'],
    })
    await writeFile(
      file,
      JSON.stringify([
        row,
        row,
        row,
        row,
        { ...row, task: 'job', passed: false, misses: ['任务未注册'] },
      ]),
    )
    expect(run('agent-eval', '--report', file)).toMatchObject({
      passRate: 0.8,
      coveredTaskPassRate: 0.5,
      lowestTaskPassRate: 0,
      byTask: [
        { task: 'filter', runs: 4, firstPassRate: 1 },
        { task: 'job', runs: 1, passRate: 0 },
      ],
    })
    await writeFile(file, JSON.stringify([{ ...row, evidence: '' }]))
    expect(() => run('agent-eval', '--report', file)).toThrow(/验收证据/)
    for (const option of ['--report', '--task']) {
      expect(() => run('agent-eval', option, '')).toThrow(/不能为空/)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const executedTests = {
  status: 'passed',
  steps: [['test']],
  executions: [{ exitCode: 0, signal: null, durationMs: 21 }],
  completed: 1,
  unitResults: { files: 1, passed: 10, failed: 0, skipped: 0, failedFiles: [], skippedFiles: [] },
}

it.each([
  ['scope', 'apps/api/src/shared/data-scope/sql.test.ts'],
  ['role-cap', 'apps/api/src/features/roles/service.test.ts'],
  ['role-cap', 'apps/api/src/features/system-closed-loop.test.ts'],
  ['notice-push', 'apps/api/src/features/notifications/notice-visibility.test.ts'],
  ['site-name', 'apps/api/src/features/params/logic.ts'],
  ['printing', 'apps/api/src/http/plugins/printing.plugin.test.ts'],
])('评测 %s 允许在 %s 修改或补回归', async (task, path) => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-task-scope-'))
  const file = join(dir, 'verify.json')
  try {
    await writeFile(file, JSON.stringify({ ...executedTests, changes: [{ path, status: 'A' }] }))
    expect(run('agent-eval', '--task', task, '--variant', 'v1', '--artifact', file)).toMatchObject({
      task,
      execution: 'passed',
      verification: 'passed',
      missingScope: [],
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('操作评测拒绝缺失变更或将用户服务验证借给无关任务', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-task-scope-'))
  const file = join(dir, 'verify.json')
  const capture = (task) => run('agent-eval', '--task', task, '--variant', 'v1', '--artifact', file)
  const save = (path, status = 'M') =>
    writeFile(file, JSON.stringify({ ...executedTests, changes: [{ path, status }] }))
  try {
    await writeFile(file, JSON.stringify(executedTests))
    expect(() => capture('scope')).toThrow(/changes/)
    await writeFile(file, JSON.stringify({ ...executedTests, changes: [] }))
    expect(() => capture('scope')).toThrow(/changes/)
    await save('apps/api/src/features/users/service.ts')
    for (const task of ['scope', 'job', 'filter']) {
      expect(capture(task)).toMatchObject({
        execution: 'passed',
        verification: 'incomplete',
        missingScope: [expect.any(String)],
      })
    }
    const mismatch = capture('job')
    await writeFile(
      file,
      JSON.stringify([
        {
          task: 'job',
          passed: true,
          attempts: 1,
          interventions: 0,
          tokens: null,
          misses: [],
          evidence: '命令通过',
          receipt: { ...mismatch, verification: 'passed' },
        },
      ]),
    )
    expect(() => run('agent-eval', '--report', file)).toThrow(/冲突/)
    await save('apps/api/src/features/users/service.test.ts', 'D')
    expect(capture('scope').verification).toBe('incomplete')
    await save('apps/api/src/features/users/../users/service.test.ts')
    expect(capture('scope').verification).toBe('incomplete')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('验收摘要拒绝计划、失败冒充通过、重复变体和环境漂移，保留人工独立判定', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-evidence-'))
  const file = join(dir, 'verify.json')
  const before = join(dir, 'before.json')
  const after = join(dir, 'after.json')
  const capture = () => run('agent-eval', '--task', 'filter', '--variant', 'v1', '--artifact', file)
  const compare = () => run('agent-eval', '--baseline', before, '--report', after)
  const report = {
    ...executedTests,
    changes: [
      { path: 'apps/api/src/shared/users-list-filters.ts', status: 'M' },
      { path: 'apps/admin/src/features/system/users/saved-views.ts', status: 'M' },
    ],
  }
  try {
    await writeFile(
      file,
      JSON.stringify({ ...report, status: 'planned', completed: 0, executions: [] }),
    )
    expect(capture).toThrow(/实际执行/)
    await writeFile(file, JSON.stringify({ ...report, completed: 0 }))
    expect(capture).toThrow(/不一致/)
    await writeFile(
      file,
      JSON.stringify({ ...report, unitResults: { ...report.unitResults, skipped: 1 } }),
    )
    const partial = capture()
    expect(partial.verification).toBe('incomplete')
    await writeFile(
      file,
      JSON.stringify({
        ...report,
        unitResults: { ...report.unitResults, todo: 1, todoFiles: ['later.test.ts'] },
      }),
    )
    expect(capture().verification).toBe('incomplete')
    await writeFile(file, JSON.stringify({ ...report, steps: [['lint']] }))
    expect(capture).toThrow(/不一致/)
    await writeFile(file, JSON.stringify({ ...report, steps: [['lint']], unitResults: null }))
    expect(capture().verification).toBe('incomplete')
    const failedUnits = { ...report.unitResults, failed: 1, failedFiles: ['example.test.ts'] }
    await writeFile(file, JSON.stringify({ ...report, unitResults: failedUnits }))
    expect(capture).toThrow(/不一致/)
    const failedRun = { exitCode: 1, signal: null, durationMs: 5 }
    await writeFile(
      file,
      JSON.stringify({
        ...report,
        status: 'failed',
        completed: 0,
        executions: [failedRun],
        unitResults: failedUnits,
      }),
    )
    expect(capture().verification).toBe('failed')
    await writeFile(file, JSON.stringify({ ...report, raw: 'sensitive detail' }))
    const receipt = capture()
    expect(receipt).toMatchObject({
      task: 'filter',
      variant: 'v1',
      verification: 'passed',
      checks: 1,
      durationMs: 21,
    })
    expect(JSON.stringify(receipt)).not.toContain('sensitive detail')
    const row = {
      task: 'filter',
      passed: true,
      attempts: 1,
      tokens: null,
      interventions: 0,
      misses: [],
      evidence: '独立断言',
      receipt,
    }
    await writeFile(
      before,
      JSON.stringify([
        { ...row, receipt: partial, passed: false, attempts: 2, misses: ['未执行'] },
      ]),
    )
    await writeFile(after, JSON.stringify([row]))
    expect(compare().comparison).toMatchObject({
      pairs: 1,
      improved: 1,
      regressed: 0,
      changes: [{ attemptsDelta: -1 }],
    })
    await writeFile(after, JSON.stringify([{ ...row, receipt: partial }]))
    expect(() => run('agent-eval', '--report', after)).toThrow(/冲突/)
    await writeFile(before, await readFile(after))
    await writeFile(
      after,
      JSON.stringify([{ ...row, receipt: { ...receipt, missingScope: undefined } }]),
    )
    expect(() => run('agent-eval', '--report', after)).toThrow(/重新生成/)
    await writeFile(
      after,
      JSON.stringify([{ ...row, task: 'job', receipt: { ...receipt, task: 'job' } }]),
    )
    expect(() => run('agent-eval', '--report', after)).toThrow(/冲突/)
    await writeFile(after, JSON.stringify([row]))
    expect(compare).toThrow(/冲突/)
    await writeFile(before, JSON.stringify([row]))
    await writeFile(after, JSON.stringify([row, row]))
    expect(compare).toThrow(/重复测量/)
    await writeFile(
      after,
      JSON.stringify([
        {
          ...row,
          receipt: { ...receipt, environment: { ...receipt.environment, lock: 'a'.repeat(64) } },
        },
      ]),
    )
    expect(compare).toThrow(/不能直接比较/)
    await writeFile(file, JSON.stringify({ ...report, steps: [[]] }))
    expect(capture).toThrow(/实际执行/)
    await writeFile(
      file,
      JSON.stringify({ ...report, unitResults: { ...report.unitResults, passed: -1 } }),
    )
    expect(capture).toThrow(/实际执行/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
