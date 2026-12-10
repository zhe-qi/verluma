import { expect, it } from 'vitest'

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
