import { expect, it } from 'vitest'

import { planTemplateMatrix } from './modules.mjs'
import { selectScopeTests } from './test-scopes.mjs'

const core = 'apps/api/src/shared/scope-sql.test.ts'
const app = 'apps/api/src/http/app.test.ts'
const ai = 'apps/api/src/features/ai/service.test.ts'
const departments = 'apps/api/src/features/departments/service.test.ts'
const notices = 'apps/api/src/features/notices/notices-inbox.test.ts'
const integration = 'apps/api/src/contract-consistency.test.ts'
const files = [core, app, ai, departments, notices, integration]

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
    expect(affected('apps/api/src/features/' + domain + '/service.ts')).toContain(cache)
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
  expect(selected('apps/api/src/shared/scope-strategy.ts')).toEqual([core, app, ai, userCost])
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
