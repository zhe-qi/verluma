import { expect, it, vi } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { aiToolContext } from '#features/ai/logic'
import { createAiCapabilityRegistry } from '#shared/ai/capabilities'
import { moduleAvailable } from '#testing/module-availability'
import { isPermission } from '@verluma/contract'

import { APPLY_FILTERS, planPageNavigation } from './ai-page-action.ts'
import { describeAiTools, fitAiTools, aiToolTokens } from './ai-tools.ts'

const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())

it.skipIf(!moduleAvailable('exports'))('模型目录仅提供可用的导出格式，受控提案必须有 CSV', () => {
  const allowed = new Set(
    ['ai:use', 'ai:mutate', 'dict:read', 'export:create', 'export:read'].filter(isPermission),
  )
  const tools = (format?: 'csv' | 'xlsx') =>
    describeAiTools(registry, allowed, false, false, false, {
      approvals: false,
      preview: false,
      ...(format
        ? {
            exportInputs: {
              csv: format === 'csv',
              schema: z.object({ format: z.literal(format) }),
            },
          }
        : {}),
    })
  try {
    vi.stubEnv('AGENT_WRITES', 'off')
    expect(tools().map((tool) => tool.name)).not.toContain('createExportJob')
    expect(tools('xlsx').find((tool) => tool.name === 'createExportJob')?.schema).toMatchObject({
      properties: { format: { const: 'xlsx' } },
    })
    vi.stubEnv('AGENT_WRITES', 'enabled')
    expect(tools('xlsx').map((tool) => tool.name)).not.toContain('proposeChange')
    expect(tools('csv').map((tool) => tool.name)).toContain('proposeChange')
  } finally {
    vi.unstubAllEnvs()
  }
})

it('同一工具目录同时支持问答、查询和操作，旧端只读约束独立生效', () => {
  const tools = (answerOnly = false) =>
    describeAiTools(
      registry,
      new Set(['ai:use', 'user:read', 'notice:read', 'notice:write', 'ai:mutate']),
      true,
      false,
      false,
      {
        approvals: false,
        preview: false,
        pageProtocol: 2,
        formPath: '/system/notices',
        answerOnly,
      },
    )
  expect(tools().map((t) => t.name)).toEqual(
    expect.arrayContaining([
      'queryUsers',
      'openPage',
      'applyPageFilters',
      'editWorkbench',
      'prefillPageForm',
      'createNoticeDraft',
    ]),
  )
  const full = tools()
  const compact = fitAiTools(full, 4096)
  expect(compact.map((t) => t.name)).toEqual(full.map((t) => t.name))
  expect(aiToolTokens(compact)).toBeLessThan(aiToolTokens(full))
  expect(compact.find((t) => t.name === 'prefillPageForm')?.schema).toMatchObject({
    type: 'object',
    properties: { title: { type: 'string' }, content: { type: 'string' }, ask: { const: true } },
  })
  expect(tools(true).every((t) => ['read', 'browser-read'].includes(t.riskTier))).toBe(true)
  expect(describeAiTools(registry, new Set(), true)).toEqual([])
})

it('回退时可单独关闭筛选，或只保留授权读取', () => {
  const tools = () =>
    describeAiTools(
      registry,
      new Set(['ai:use', 'user:read', 'ai:mutate', 'user:write']),
      true,
      false,
      false,
      {
        approvals: true,
        preview: false,
        pageProtocol: 2,
      },
    )
  try {
    vi.stubEnv('AI_DISABLED_ACTIONS', 'applyPageFilters')
    expect(tools().map((tool) => tool.name)).toContain('openPage')
    expect(tools().map((tool) => tool.name)).not.toContain('applyPageFilters')
    vi.stubEnv('AI_DISABLED_ACTIONS', '*')
    expect(tools().every((tool) => ['browser-read', 'read'].includes(tool.riskTier))).toBe(true)
    expect(tools().map((tool) => tool.name)).toContain('queryUsers')
  } finally {
    vi.unstubAllEnvs()
  }
})

it('按来源核对历史、跨页和待答任务，不解析用户原话', () => {
  const target = { pathname: '/system/users', set: { status: 'active' }, allowCrossPage: true }
  const plan = (
    input: unknown,
    args?: Record<string, string>,
    redactions: string[] = [],
    pending?: { type: string; status: 'active' | 'disabled' },
  ) =>
    planPageNavigation(
      APPLY_FILTERS,
      input,
      {
        sourcePathname: '/dashboard',
        navigationTaskId: crypto.randomUUID(),
        conversation: { id: crypto.randomUUID() },
        messages: args ? aiToolContext('queryUsers', 'one', args, {}, 'id').messages : [],
        redactions: new Set(redactions),
        pending,
      },
      'apply',
    )
  expect(plan(target)?.navigation).toMatchObject({ inherit: true, search: target.set })
  expect(plan({ ...target, allowCrossPage: false })).toBeUndefined()
  const previous = { ...target, source: 'previous' }
  expect(plan(previous)).toBeUndefined()
  expect(plan(previous, target.set, ['keyword'])).toBeUndefined()
  expect(plan(previous, { ...target.set, roleName: '测试' })).toBeUndefined()
  expect(plan(previous, { ...target.set, keyword: 'test' })).toBeUndefined()
  expect(plan(previous, target.set)?.navigation).toMatchObject({
    inherit: true,
    search: target.set,
  })
  expect(plan({ ...previous, scope: 'all' }, target.set)).toBeUndefined()
  expect(plan({ ...target, source: 'fixed' })).toBeUndefined()
  const resume = { ...target, source: 'pending', scope: 'all' }
  expect(plan(resume)).toBeUndefined()
  expect(plan(resume, undefined, [], { type: 'scope', status: 'disabled' })).toBeUndefined()
  expect(
    plan(resume, undefined, [], { type: 'scope', status: 'active' })?.navigation,
  ).toMatchObject({ inherit: false, search: { status: 'active', view: 'all' } })
})
