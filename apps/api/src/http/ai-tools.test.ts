import { expect, it, vi } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { aiToolContext, makeAiUserContext } from '#features/ai/logic'
import { createAiCapabilityRegistry } from '#shared/ai-capabilities'

import { APPLY_FILTERS, planPageNavigation, userListFollowup } from './ai-page-action.ts'
import { describeAiTools } from './ai-tools.ts'

const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())

it.each([
  ['帮我从页面中筛选', true],
  ['我要你帮我筛选', true],
  ['帮我筛选启用的用户', true],
  ['请在用户管理页筛选停用账号，告诉我有多少人', true],
  ['怎么帮我筛选启用的用户', false],
  ['不要帮我从页面中筛选', false],
  ['帮我查询启用用户', true],
  ['帮我筛选条件做个说明', true],
  ['当前页面有哪些筛选条件', true],
])('普通对话按能力提供页面工具，明确限制优先 %s', (intent, mode) => {
  const tools = describeAiTools(registry, new Set(['ai:use', 'user:read']), true, false, false, {
    approvals: false,
    selected: false,
    preview: false,
    prefill: false,
    intent,
    pageProtocol: 2,
    sourcePathname: '/system/users',
  })
  expect(tools.some(({ name }) => name === 'navigateToPage')).toBe(false)
  expect(tools.some(({ name }) => name === 'applyPageFilters')).toBe(mode)
  expect(tools.some(({ name }) => name === 'queryUsers')).toBe(true)
})

it.each([
  '帮我从页面中筛选',
  '我要你帮我筛选',
  '那就直接在这页筛一下',
  '用户管理页只看启用的',
  '不用跳转，直接在当前页筛选启用账号',
  '帮我筛选并给出总数',
  '帮我筛选并统计总数',
])('兼容执行端可请求有回执的筛选，不能直接改地址 %s', (intent) => {
  const options = {
    approvals: false,
    selected: false,
    preview: false,
    prefill: false,
    intent,
    pageProtocol: 2 as const,
    sourcePathname: '/system/users',
  }
  const tools = describeAiTools(
    registry,
    new Set(['ai:use', 'user:read']),
    true,
    false,
    false,
    options,
  )
  expect(tools.map(({ name }) => name)).toContain('applyPageFilters')
  expect(tools.map(({ name }) => name)).not.toContain('navigateToPage')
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
        intent: '在用户管理筛选启用账号',
        approvals: true,
        selected: false,
        preview: false,
        prefill: false,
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

it('只有本次模型窗口里同对象、未裁剪且可完整表达的条件可以续用', () => {
  const target = { pathname: '/system/users', set: { status: 'active' }, allowCrossPage: true }
  const plan = (
    args: Record<string, string> | undefined,
    redactions: string[] = [],
    intent = '把刚才那批放到用户管理',
  ) =>
    planPageNavigation(
      APPLY_FILTERS,
      target,
      {
        sourcePathname: '/dashboard',
        stayHere: false,
        intent,
        navigationTaskId: crypto.randomUUID(),
        conversation: { id: crypto.randomUUID() },
        messages: args ? aiToolContext('queryUsers', 'one', args, {}, 'id').messages : [],
        redactions: new Set(redactions),
      },
      'apply',
    )
  expect(plan(undefined)).toBeUndefined()
  expect(plan(target.set, ['keyword'])).toBeUndefined()
  expect(plan({ ...target.set, roleName: '测试' })).toBeUndefined()
  expect(plan({ ...target.set, keyword: 'test' })).toBeUndefined()
  expect(plan(target.set, [], '把刚才那 11 人放到用户管理')).toBeUndefined()
  expect(plan(target.set, [], '帮我筛选启用的用户')).toBeUndefined()
  expect(plan(target.set)?.navigation).toMatchObject({ inherit: false, search: target.set })
  expect(plan(target.set, [], '帮我从页面中筛选')?.navigation).toMatchObject({
    inherit: true,
    search: target.set,
  })
})

it('单一状态的用户查询保留可复用的列表条件，统计分布仍可用组织指标', () => {
  const names = (intent: string) =>
    describeAiTools(registry, new Set(['ai:use', 'user:read']), true, false, false, {
      approvals: false,
      selected: false,
      preview: false,
      prefill: false,
      intent,
      pageProtocol: 2,
      sourcePathname: '/dashboard',
    }).map(({ name }) => name)
  for (const question of ['查启用账号', '请帮我查询所有可见的停用用户']) {
    expect(names(question)).toContain('queryUsers')
    expect(names(question)).not.toContain('queryOrgMetrics')
  }
  expect(names('查询启用和停用账号的分布')).toContain('queryOrgMetrics')
})

it.each(['打开工作台查看最近新增用户', '去看板看看最近新增的用户'])(
  '明确打开工作台查看数据时只提供导航，避免同一步混入组件查询 %s',
  (intent) => {
    const names = (text: string) =>
      describeAiTools(registry, new Set(['ai:use', 'user:read']), true, false, false, {
        approvals: false,
        selected: false,
        preview: false,
        prefill: false,
        intent: text,
        pageProtocol: 2,
        sourcePathname: '/system/users',
      }).map(({ name }) => name)
    expect(names(intent)).toEqual(['openPage'])
    expect(names('工作台有哪些可用组件？')).toContain('listWorkbenchComponents')
    expect(names('不要' + intent)).not.toContain('openPage')
  },
)

it('仅从紧邻的单次可见用户查询承接页面指令，显式禁止跨页始终优先', () => {
  const intent = '请帮我在页面上过滤一下'
  const status = { status: 'disabled' }
  const previous = makeAiUserContext('查停用用户').messages
  const current = makeAiUserContext(intent).messages
  const list = aiToolContext('queryUsers', 'list', status, {}, 'id').messages
  const turn = {
    sourcePathname: '/dashboard',
    stayHere: false,
    intent,
    navigationTaskId: crypto.randomUUID(),
    conversation: { id: crypto.randomUUID() },
    messages: [...previous, ...list, ...current],
    redactions: new Set<string>(),
  }
  const followup = userListFollowup(turn)
  expect(followup).toEqual({ status: 'disabled', confirm: false })
  const target = { pathname: '/system/users', set: status }
  const plan = (input: unknown) =>
    planPageNavigation(APPLY_FILTERS, input, { ...turn, followup }, 'apply')
  expect(plan(target)?.navigation).toMatchObject({ inherit: true, search: status })
  expect(plan({ ...target, allowCrossPage: false })).toBeUndefined()
  expect(plan({ ...target, set: { status: 'active' } })).toBeUndefined()
  expect(plan({ ...target, scope: 'all' })).toBeUndefined()
  expect(plan({ ...target, pathname: '/system/roles' })).toBeUndefined()
  expect(userListFollowup({ ...turn, stayHere: true })).toBeUndefined()
  expect(userListFollowup({ ...turn, redactions: new Set(['departmentId']) })).toBeUndefined()
  for (const messages of [
    [],
    [...list, ...list],
    [...list, ...makeAiUserContext('换个话题').messages],
    aiToolContext('queryOrgMetrics', 'metric', { metric: 'users_by_status' }, {}, 'id').messages,
    aiToolContext('queryRoles', 'roles', status, {}, 'id').messages,
    aiToolContext('queryUsers', 'dept', { ...status, departmentName: '研发中心' }, {}, 'id')
      .messages,
    aiToolContext('queryUsers', 'keyword', { ...status, keyword: 'eval' }, {}, 'id').messages,
  ]) {
    expect(
      userListFollowup({ ...turn, messages: [...previous, ...messages, ...current] }),
    ).toBeUndefined()
  }
  for (const text of [
    '帮我筛选',
    '别从页面中筛选',
    '怎么从页面中筛选',
    '把刚才的结果放到用户管理，先确认范围，但改成启用',
  ]) {
    expect(userListFollowup({ ...turn, intent: text })).toBeUndefined()
  }
})
