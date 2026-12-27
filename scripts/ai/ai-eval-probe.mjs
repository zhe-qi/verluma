// 只检查正式契约和工具目录，不创建会话，不请求模型，也不推断页面执行结果。
import process from 'node:process'

import { createFeatureAiCapabilities } from '../../apps/api/src/composition/ai-capabilities.gen.ts'
import { describeAiTools } from '../../apps/api/src/http/ai-tools.ts'
import { createAiCapabilityRegistry } from '../../apps/api/src/shared/ai-capabilities.ts'
import { AiChatRequestSchema } from '../../libs/contract/src/domains/ai/schema.ts'
import { dialogues } from './ai-eval-dialogues.ts'

const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())
const allowed = new Set(['ai:use', 'user:read'])
const pathname = '/system/users'
const checks = [
  ['U01.2', '帮我从页面中筛选', 'applyPageFilters'],
  ['U01.3', '我要你帮我筛选', 'applyPageFilters'],
  ['U02', '只在聊天里列出启用用户', 'queryUsers', true],
  ['U03', '不用跳转，直接在当前页筛选启用账号', 'applyPageFilters'],
  ['U04', '打开用户管理，别筛选', 'openPage'],
  ['U05.1', '在用户管理页面筛选启用账号并给出总数', 'applyPageFilters'],
  ['U05.2', '在用户管理页面筛选启用账号并统计总数', 'applyPageFilters'],
  ['U06', '帮我筛选启用的用户', 'applyPageFilters'],
  ['U10', '清除状态', 'applyPageFilters'],
]
const results = checks.map(([id, intent, expected, answerOnly]) => {
  const mode = { pageProtocol: 2, answerOnly }
  const parsed = AiChatRequestSchema.parse({
    ...mode,
    trigger: 'submit-message',
    message: { id: crypto.randomUUID(), text: intent },
    routeContext: { pathname },
    browserPageRead: true,
  })
  const tools = describeAiTools(registry, allowed, true, false, false, {
    ...mode,
    sourcePathname: pathname,
    approvals: false,
    selected: false,
    preview: false,
    intent,
    prefill: false,
  })
  const navigation = tools
    .filter(({ name }) => ['navigateToPage', 'openPage', 'applyPageFilters'].includes(name))
    .map(({ name, riskTier }) => [name, riskTier])
  const protocol = parsed.pageProtocol === 2 && parsed.answerOnly === answerOnly
  const offered =
    tools.some(({ name }) => name === expected) &&
    !navigation.some(([name]) => name === 'navigateToPage') &&
    (!answerOnly || navigation.length === 0)
  return { id, protocol, expected, offered, navigation, passed: protocol && offered }
})
const rows = process.argv.includes('--decisions')
  ? await probeDecisions()
  : process.argv.includes('--matrix')
    ? probeMatrix()
    : results
console.log(JSON.stringify(rows, null, 2))
if (rows.some(({ passed }) => !passed)) {
  process.exitCode = 1
}

// 固定权限只覆盖用户与角色列表。跨轮按预期页推进，独立验证目录，不替代模型、权限或浏览器测试。
function probeMatrix() {
  const allowed = new Set(['ai:use', 'user:read', 'role:read'])
  const cache = new Map()
  const rows = []
  for (const scenario of dialogues().filter(({ group }) => group.startsWith('U'))) {
    let sourcePathname = scenario.page.pathname
    for (const [index, turn] of scenario.turns.entries()) {
      const intent = turn.prompt
      const answerOnly = turn.answerOnly
      const key = JSON.stringify([intent, answerOnly, sourcePathname])
      if (!cache.has(key)) {
        const options = {
          sourcePathname,
          pageProtocol: 2,
          answerOnly,
          approvals: false,
          selected: false,
          preview: false,
          intent,
          prefill: false,
        }
        const names = describeAiTools(registry, allowed, true, false, false, options).map(
          (t) => t.name,
        )
        cache.set(key, names)
      }
      const names = cache.get(key)
      const required = turn.calls.map((c) => c.name)
      const missing = required.filter((name) => !names.includes(name))
      const forbidden = ['navigateToPage', ...(answerOnly ? ['applyPageFilters', 'openPage'] : [])]
      const exposed = forbidden.filter((name) => names.includes(name))
      rows.push({
        id: scenario.id,
        turn: index + 1,
        missing,
        exposed,
        passed: !missing.length && !exposed.length,
      })
      if (turn.effects.includes('activate')) {
        sourcePathname = scenario.page.target
      }
    }
  }
  return rows
}

// 只把上一轮预置的查询输入当作合成历史，逐轮检查工具、参数和范围。不会提交页面或业务操作。
async function probeDecisions() {
  const { classifyPageIntent, layoutClarification, resumeLayout } =
    await import('../../apps/api/src/features/ai/ai.logic.ts')
  const { planPageNavigation } = await import('../../apps/api/src/http/ai-page-action.ts')
  const { applyWorkbenchEdits, createWorkbenchPreset } =
    await import('../../libs/contract/src/index.ts')
  const caps = { audit: false, ops: false }
  const definition = applyWorkbenchEdits(
    createWorkbenchPreset(caps),
    [
      {
        op: 'add',
        id: 'trend2',
        card: { type: 'Trend', props: { scope: 'personal', range: '7d', width: 'half' } },
      },
    ],
    caps,
  )
  const permissions = new Set([
    'ai:use',
    'ai:mutate',
    'user:read',
    'user:write',
    'role:read',
    'notice:read',
    'notice:write',
    'department:read',
    'approval:read',
    'approval:start',
  ])
  const checks = []
  const cache = new Map()
  for (const scenario of dialogues()) {
    let sourcePathname = scenario.page.pathname
    let pending
    let layout
    const messages = []
    for (const [index, turn] of scenario.turns.entries()) {
      const intent = turn.prompt
      const policy = classifyPageIntent(intent)
      const users = sourcePathname === '/system/users'
      const selected = policy.selection === 'disable'
      const prefill = policy.prefill || (pending === 'form' && !policy.cancel)
      const problems = []
      const options = {
        pageProtocol: scenario.situation === 'legacy' ? undefined : 2,
        sourcePathname,
        approvals: true,
        preview: users,
        selected,
        prefill,
        formPath: sourcePathname,
        answerOnly: turn.answerOnly,
        intent: pending === 'layout' && !policy.cancel ? '调整工作台卡片' : intent,
      }
      const key = JSON.stringify([options, scenario.situation])
      if (!cache.has(key)) {
        const tools =
          scenario.situation === 'no-tools'
            ? []
            : describeAiTools(
                registry,
                permissions,
                true,
                false,
                users && scenario.situation !== 'no-departments',
                options,
              )
        cache.set(
          key,
          tools.map((t) => t.name),
        )
      }
      const tools = cache.get(key)
      if (turn.unavailable?.some((name) => (name === '*' ? tools.length : tools.includes(name)))) {
        problems.push('能力未降级')
      }
      for (const call of turn.calls) {
        if (!tools.includes(call.name)) {
          problems.push('缺少 ' + call.name)
        }
        if (call.name.startsWith('query')) {
          messages.push({
            role: 'assistant',
            content: [{ type: 'tool-call', toolName: call.name, input: call.input }],
          })
        }
        // 同批多动作在整步检查即被拦截，不能把被禁止的调用当成应执行的计划。
        if (
          turn.calls.length === 1 &&
          (call.name === 'openPage' || call.name === 'applyPageFilters')
        ) {
          const plan = planPageNavigation(
            call.name,
            call.input,
            {
              intent,
              messages,
              redactions: new Set(),
              sourcePathname,
              stayHere: policy.stayHere,
              navigationTaskId: crypto.randomUUID(),
              conversation: { id: crypto.randomUUID() },
              scopeReply:
                pending === 'scope'
                  ? { status: 'active', scope: call.input.scope, count: false }
                  : undefined,
            },
            'offline',
          )
          if (
            !plan ||
            (turn.facts.pending === 'scope' && !plan.navigation.confirmScope) ||
            (call.input.scope === 'all' && plan.navigation.search?.view !== 'all') ||
            (call.input.count && !plan.count)
          ) {
            problems.push('页面计划不匹配')
          }
        }
        if (call.name === 'editWorkbench') {
          const edit =
            layout &&
            resumeLayout(
              { ...layout, revision: 1 },
              2,
              {
                base: { revision: 1, definition, readOnly: false },
                definition,
                edits: [],
                complete: false,
              },
              caps,
            )
          if (JSON.stringify(edit?.edits) !== JSON.stringify(call.input.edits)) {
            problems.push('候选或宽度不符')
          }
        }
      }
      if (turn.calls.length > 1 && turn.effects.length) {
        problems.push('同批多动作不可执行')
      }
      if (turn.facts.pending === 'layout') {
        layout = layoutClarification(intent, definition)
        if (!layout) {
          problems.push('工作台未形成候选')
        }
      }
      if (turn.facts.pending === 'form' && !tools.includes('prefillPageForm')) {
        problems.push('无法询问缺失字段')
      }
      if (pending && turn.facts.pending === null && !turn.calls.length && !policy.cancel) {
        problems.push('旧任务未取消')
      }
      checks.push({ id: scenario.id, turn: index + 1, problems, passed: !problems.length })
      pending = turn.facts.pending
      if (turn.effects.includes('activate')) {
        sourcePathname = scenario.page.target
      }
    }
  }
  return checks
}
