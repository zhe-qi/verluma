import { createRequire } from 'node:module'

import { expect, it } from 'vitest'

import { planTemplateMatrix } from '../template/modules.mjs'
import { describeScope, selectScopeTests, testsForChanges } from '../template/test-scopes.mjs'

const core = 'apps/api/src/shared/data-scope/sql.test.ts'
const app = 'apps/api/src/http/app.test.ts'
const ai = 'apps/api/src/features/ai/service.test.ts'
const departments = 'apps/api/src/features/departments/service.test.ts'
const notices = 'apps/api/src/features/notices/notices-inbox.test.ts'
const integration = 'apps/api/src/contract-consistency.test.ts'
const files = [core, app, ai, departments, notices, integration]

it('作用域描述可同步加载，装配全量时仍按执行入口的实际单测范围解释', () => {
  const scope = createRequire(import.meta.url)('../template/test-scopes.mjs')
  const changes = [
    { path: 'apps/api/src/features/ai/module.ts', status: 'M' },
    { path: 'apps/api/src/shared/data-scope/sql.ts', status: 'D' },
    { path: 'apps/admin/src/routeTree.gen.ts', status: 'M' },
  ]
  expect(planTemplateMatrix(changes).mode).toBe('full')
  expect(scope.describeScope(changes)).toEqual({
    all: false,
    modules: ['core', 'ai'],
    widePaths: [],
  })
  expect(testsForChanges(files, changes, [notices]).files).toEqual([
    core,
    app,
    ai,
    notices,
    integration,
  ])
})

it('作用域描述区分无单测、独立生成物、未知路径和缺失差异', () => {
  const docs = { path: 'README.md', status: 'M' }
  const generated = { path: 'apps/admin/src/routeTree.gen.ts', status: 'M' }
  const source = { path: ai, status: 'D' }
  const unknown = { path: 'unknown', status: 'A' }
  const lock = { path: 'pnpm-lock.yaml', status: 'M' }
  expect(describeScope([docs])).toEqual({ all: false, modules: [], widePaths: [] })
  expect(describeScope([docs, generated])).toEqual({
    all: true,
    modules: [],
    widePaths: [generated.path],
  })
  expect(describeScope([generated, docs, unknown, source, lock, unknown])).toEqual({
    all: true,
    modules: [],
    widePaths: [unknown.path, lock.path],
  })
  expect(describeScope([])).toEqual({ all: true, modules: [], widePaths: [] })
  expect(testsForChanges(files, [source, unknown]).files).toEqual(files)
})

it('core 运行核心服务与 HTTP 入口的测试', () => {
  expect(selectScopeTests(files, { core: true, modules: [] })).toEqual([core, app])
})

it('模块只运行自己的单测以及对应的跨模块集成测试', () => {
  expect(selectScopeTests(files, { core: false, modules: ['departments'] })).toEqual([
    departments,
    integration,
  ])
  expect(selectScopeTests(files, { core: false, modules: ['notices'] })).toEqual([notices])
})

it('混合改动合并用例，跨模块用例只出现一次', () => {
  expect(selectScopeTests(files, { core: true, modules: ['departments', 'ai'] })).toEqual([
    core,
    app,
    ai,
    departments,
    integration,
  ])
  expect(selectScopeTests(files, null)).toEqual(files)
})

it('共享查询和提案随实际消费者选测，受控导出还需覆盖导出服务', () => {
  const proposals = 'apps/api/src/features/proposals/service.test.ts'
  const health = 'apps/api/src/features/dict-health/ai.test.ts'
  const external = 'apps/api/src/http/plugins/external.plugin.test.ts'
  const exports = 'apps/api/src/features/exports/service.test.ts'
  const discovered = [core, proposals, health, external, exports]
  const affected = (...paths) => selectScopeTests(discovered, planTemplateMatrix(paths).testScopes)
  for (const path of [
    'apps/api/src/features/proposals/service.ts',
    'apps/api/src/features/dict-health/agent.ts',
    'apps/api/src/shared/agent-query.ts',
  ]) {
    expect(affected(path)).toEqual([proposals, health, external])
  }
  expect(affected('apps/api/src/shared/controlled-export.ts')).toEqual([
    proposals,
    health,
    external,
    exports,
  ])
  expect(affected('apps/api/src/features/ai/service.ts')).toEqual([proposals, health])
  expect(affected('apps/api/src/features/external/service.ts')).toEqual([proposals, external])
  expect(affected('apps/api/src/shared/data-scope/sql.ts')).toEqual([core])
})

it('追踪导出、数据库错误和缓存消费者均补跑跨域集成用例', () => {
  const cache = 'apps/api/src/features/cache-integration.test.ts'
  const traces = 'apps/api/src/http/plugins/ai.plugin.test.ts'
  const imports = 'apps/api/src/features/imports/service.test.ts'
  const affected = (path) =>
    selectScopeTests([cache, traces, imports], planTemplateMatrix([path]).testScopes)
  expect(affected('apps/api/src/infra/db.layer.ts')).toContain(imports)
  for (const file of ['otel.layer', 'otel-redaction']) {
    expect(affected('apps/api/src/infra/' + file + '.ts')).toContain(traces)
  }
  for (const domain of ['dicts', 'params', 'notifications', 'notices', 'dashboard']) {
    const path = 'apps/api/src/features/' + domain + '/service.ts'
    expect(planTemplateMatrix([path]).testScopes.extra).toContain(cache)
  }
})

it('PR 在交付归属之外按业务影响补测，并保留文档零选与未知路径全选', () => {
  const cost = 'apps/api/src/features/crud-query-cost.test.ts'
  const userCost = 'apps/api/src/features/departments/user-query-cost.test.ts'
  const concurrency = 'apps/api/src/features/departments/user-management-concurrency.test.ts'
  const all = [...files, cost, userCost, concurrency]
  const selected = (...paths) => selectScopeTests(all, planTemplateMatrix(paths).testScopes)
  const users = 'apps/api/src/features/users/repo.ts'
  const roles = 'apps/api/src/features/roles/service.ts'
  expect(selected(users)).toEqual([core, app, cost, userCost, concurrency])
  expect(selected({ path: users, status: 'D' })).toEqual(selected(users))
  expect(selected('apps/api/src/features/users/service.ts')).toContain(notices)
  expect(selected('apps/api/src/shared/data-scope/strategy.ts')).toEqual([core, app, ai, userCost])
  const adapters = 'apps/api/src/features/approvals/adapters.test.ts'
  expect(
    planTemplateMatrix(['apps/api/src/features/notices/service.ts']).testScopes.extra,
  ).toContain(adapters)
  expect(selected(roles)).toEqual([core, app, cost, concurrency])
  expect(selected(roles, users, 'apps/api/src/features/departments/repo.ts')).toEqual([
    core,
    app,
    departments,
    integration,
    cost,
    userCost,
    concurrency,
  ])
  expect(selected('apps/api/src/shared/notice-visibility.ts')).toEqual([core, app, notices])
  expect(selected('apps/api/src/features/notices/repo.ts')).toEqual([notices, cost])
  expect(selected('README.md')).toEqual([])
  expect(selected('unknown')).toEqual(all)
})

it('界面专项和指引只跑对应检查，混合提交仍保留业务回归和完整装配兜底', () => {
  const light = [
    'apps/admin/e2e/locale.spec.ts',
    'apps/admin/src/features/auth/step-up-dialog.browser.test.tsx',
    'apps/admin/messages/zh-CN.json',
    'AGENTS.md',
    '.agents/skills/new-vertical-slice/SKILL.md',
    '.gitleaksignore',
  ]
  for (const file of light) {
    const result = planTemplateMatrix([file])
    expect.soft(result.scenarios.length, file).toBe(0)
    expect.soft(selectScopeTests(files, result.testScopes), file).toHaveLength(0)
  }
  const service = 'apps/api/src/features/users/service.ts'
  expect(planTemplateMatrix([...light, service])).toEqual(planTemplateMatrix([service]))
  for (const path of ['scripts/template/create.ts', 'pnpm-lock.yaml', 'unknown']) {
    expect(planTemplateMatrix([...light, path]).mode).toBe('full')
  }
})

it('PR 直接复用本地界面选测，文件引擎、打印和开发工具按需运行', async () => {
  const { ciChecks, uiChecks } = await import('../verify/ci.mjs')
  const changes = (path) => [{ path, status: 'M' }]
  const checks = (path) => ciChecks(changes(path), planTemplateMatrix([path]))
  const locale = 'apps/admin/e2e/locale.spec.ts'
  const translations = [locale, 'apps/admin/messages/zh-CN.json']
  for (const path of translations) {
    expect(checks(path)).toMatchObject({
      units: false,
      native: false,
      buildNative: false,
      tools: false,
      pdf: false,
      matrixNative: false,
    })
  }
  for (const steps of await Promise.all(translations.map((path) => uiChecks(changes(path))))) {
    expect(steps).toEqual([['--filter', '@verluma/admin', 'test:e2e', 'e2e/locale.spec.ts']])
  }
  const browser = 'src/features/auth/step-up-dialog.browser.test.tsx'
  expect(await uiChecks(changes('apps/admin/' + browser))).toContainEqual([
    '--filter',
    '@verluma/admin',
    'test:browser',
    browser,
    'src/features/auth/enterprise-identity/index.browser.test.tsx',
    'src/features/system/enterprise-identity/index.browser.test.tsx',
  ])
  expect(await uiChecks(changes('apps/admin/e2e/fixtures/mock-api.ts'))).toContainEqual(
    expect.arrayContaining(['test:e2e', 'e2e/locale.spec.ts', 'e2e/smoke.spec.ts']),
  )
  expect(await uiChecks(changes('AGENTS.md'))).toEqual([])
  expect(checks('scripts/mcp/smoke.ts')).toMatchObject({ tools: true, units: false })
  expect(checks('apps/api/src/features/users/service.ts')).toMatchObject({
    units: true,
    native: false,
    matrixNative: false,
  })
  expect(checks('libs/csv/src/worker.ts')).toMatchObject({
    units: true,
    native: true,
    buildNative: true,
    matrixNative: true,
  })
  expect(checks('libs/typst/src/assets.ts').pdf).toBe(true)
  expect(ciChecks(undefined, planTemplateMatrix())).toMatchObject({
    units: true,
    native: true,
    tools: true,
    pdf: true,
    full: true,
    matrixNative: true,
  })
  expect(await uiChecks(undefined)).toHaveLength(2)
  expect(ciChecks(changes(locale), undefined).units).toBe(true)
})

it('派生工程按部署变更检查预设，缺失差异时保留完整检查', async () => {
  const { ciChecks } = await import('../verify/ci.mjs')
  const derived = (path) => ciChecks([{ path, status: 'M' }], undefined)
  expect(derived('scripts/deploy/verify.mjs')).toMatchObject({ full: false, deploy: true })
  expect(derived('scripts/deploy/compose/compose.yml').deploy).toBe(true)
  expect(derived('apps/api/dev/deployment-check.mjs').deploy).toBe(true)
  expect(derived('apps/api/dev/deployment-check/ops.mjs').deploy).toBe(true)
  expect(derived('apps/admin/messages/zh-CN.json').deploy).toBe(false)
  expect(ciChecks(undefined, undefined).deploy).toBe(true)
  expect(ciChecks(undefined, planTemplateMatrix()).deploy).toBe(true)
})

it.each([
  ['features/system/users/assign-roles-dialog.tsx', 'table-actions'],
  ['features/_example/watermark.tsx', 'watermark'],
  ['components/layout/mobile-header-actions.tsx', 'mobile-header'],
])('单独修改 %s 仍选中对应的端到端用例', async (source, spec) => {
  const { uiChecks } = await import('../verify/ci.mjs')
  const steps = await uiChecks([{ path: 'apps/admin/src/' + source, status: 'M' }])
  expect(steps).toContainEqual(expect.arrayContaining(['test:e2e', 'e2e/' + spec + '.spec.ts']))
})
