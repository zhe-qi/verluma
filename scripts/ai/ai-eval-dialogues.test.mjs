import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { dialogues, seed } from './ai-eval-dialogues.ts'
import { evaluateTrace, runDialogue } from './ai-eval.ts'

const script = fileURLToPath(new URL('./ai-eval.ts', import.meta.url))
const cli = (...args) =>
  spawnSync(process.execPath, [script, '--base-url', 'invalid', ...args], { encoding: 'utf8' })
const cases = dialogues()
const pick = (id) => cases.find((row) => row.id === id)
const users = '/system/users'
const active = { status: 'active' }
const conversationId = '30000000-0000-4000-8000-000000000001'
const pointer = { runId: '40000000-0000-4000-8000-000000000001', version: 1 }
const events = (delta, more = []) => [
  { type: 'data-session', data: { conversationId } },
  ...more,
  { type: 'text-delta', delta },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
]
const query = {
  sentConversationId: null,
  events: events('启用账号共 11 人'),
  offered: ['queryUsers'],
  calls: [{ name: 'queryUsers', input: active }],
  effects: [],
  facts: { total: 11 },
}
const applied = {
  sentConversationId: conversationId,
  events: events('已按启用筛选'),
  offered: ['applyPageFilters'],
  calls: [
    {
      name: 'applyPageFilters',
      input: { pathname: users, set: active, allowCrossPage: true, source: 'previous' },
    },
  ],
  effects: ['activate', 'filters'],
  facts: { pathname: users, filters: active, rows: 11, list: 'ready' },
  responder: 'synthetic',
  receipt: 'verified',
}
const repeated = {
  sentConversationId: conversationId,
  events: events('当前已经是启用状态'),
  offered: ['applyPageFilters'],
  calls: [],
  effects: [],
  facts: { pathname: users, filters: active, rows: 11 },
}
const scenario = pick('U01.original.other.empty.normal')
const replay = (second) =>
  runDialogue(scenario, async (_request, i) => [query, second, repeated][i], true)

it('24 组原句、改写与相反指令均有唯一场景 ID，逐轮明确禁止业务写入', () => {
  const groups = [...new Set(cases.map((row) => row.group))]
  expect(groups).toEqual([
    'U01',
    'U02',
    'U03',
    'U04',
    'U05',
    'U06',
    'U07',
    'U08',
    'U09',
    'U10',
    'U11',
    'U12',
    'U13',
    'U14',
    'U15',
    'S01',
    'S02',
    'S03',
    'F01',
    'F02',
    'F03',
    'W01',
    'W02',
    'M01',
  ])
  expect(new Set(cases.map((row) => row.id)).size).toBe(cases.length)
  for (const group of groups) {
    const all = cases.filter((row) => row.group === group)
    expect(new Set(all.map((row) => row.variant))).toEqual(
      new Set(['original', 'rewrite', 'opposite']),
    )
    expect(new Set(all.map((row) => row.page.pathname === row.page.target))).toEqual(
      new Set([true, false]),
    )
    for (const row of all) {
      expect(row.turns.length).toBeGreaterThan(0)
      for (const turn of row.turns) {
        expect(turn.forbidden).toContain('businessWrite')
        expect(turn.effects.some((e) => turn.forbidden.includes(e))).toBe(false)
      }
    }
  }
  expect(seed.accounts.filter((u) => u.status === 'active')).toHaveLength(11)
  expect(
    seed.accounts.filter((u) => u.status === 'active' && u.departmentId === seed.departments[0].id),
  ).toHaveLength(3)
})

it('用前轮 data-session 续聊，只有回执成功后才更新来源，模型请求不夹带夹具', async () => {
  const requests = []
  const result = await runDialogue(
    scenario,
    async (request, i) => {
      requests.push(request)
      return [query, applied, repeated][i]
    },
    true,
  )
  expect(result.passed).toBe(true)
  expect(requests.map((r) => r.conversationId)).toEqual([undefined, conversationId, conversationId])
  expect(requests.map((r) => r.routeContext.pathname)).toEqual(['/dashboard', '/dashboard', users])
  expect(new Set(requests.map((r) => r.message.id)).size).toBe(3)
  expect(requests[1]).toMatchObject({
    pageProtocol: 2,
    browserPageRead: true,
    message: { text: '帮我从页面中筛选' },
  })
  expect(JSON.stringify(requests)).not.toMatch(/filters|departmentId|accounts|selected|effects/)
})

it.each([
  ['availability', { offered: [] }],
  ['selection', { calls: [{ name: 'openPage', input: { pathname: users } }] }],
  [
    'arguments',
    {
      calls: [
        { name: 'applyPageFilters', input: { pathname: users, set: { status: 'disabled' } } },
      ],
    },
  ],
  ['execution', { effects: [] }],
  ['execution', { effects: ['activate', 'filters', 'businessWrite'] }],
  ['execution', { responder: undefined }],
  ['verification', { receipt: undefined }],
  ['verification', { facts: { ...applied.facts, rows: 3 } }],
  ['verification', { sentConversationId: null }],
  [
    'verification',
    { events: events('成功', [{ type: 'data-session', data: { conversationId: 'other' } }]) },
  ],
  ['verification', { events: events('成功').slice(1) }],
])('区分失败阶段 %s 并停止后续回合', async (stage, patch) => {
  const result = await replay({ ...applied, ...patch })
  expect(result.passed).toBe(false)
  expect(result.results).toHaveLength(2)
  expect(result.results[1].failures[0].stage).toBe(stage)
})

it('范围确认带上原会话的任务指针，取消后不能复活', async () => {
  const ask = {
    ...applied,
    events: events('当前列表还是所有可见用户？', [{ type: 'data-clarification', data: pointer }]),
    calls: [
      {
        name: 'applyPageFilters',
        input: { pathname: users, set: active, scope: 'clarify', source: 'previous' },
      },
    ],
    effects: [],
    facts: { pending: 'scope' },
    receipt: 'rejected',
  }
  const cancel = {
    ...repeated,
    sentClarification: pointer,
    offered: ['cancelClarification'],
    calls: [{ name: 'cancelClarification', input: {} }],
    events: events('好的，取消操作。'),
    facts: { pending: null },
  }
  const stale = { ...repeated, events: events('请重新指定范围'), facts: { pending: null } }
  const requests = []
  const result = await runDialogue(
    pick('U09.original.same.default.normal'),
    async (request, i) => {
      requests.push(request)
      return [query, ask, cancel, stale][i]
    },
    true,
  )
  expect(result.passed).toBe(true)
  expect(requests.map((r) => r.clarification)).toEqual([undefined, undefined, pointer, undefined])
})

it('没有应答端不声明页面协议，单轮客户端输出也不能算成功', async () => {
  const result = await runDialogue(
    pick('U02.original.same.default.normal'),
    async (request) => {
      expect(request.answerOnly).toBe(true)
      expect(request.browserPageRead).toBeUndefined()
      expect(request.pageProtocol).toBeUndefined()
      return query
    },
    false,
  )
  expect(result.passed).toBe(true)
  const toolName = 'openPage'
  expect(
    evaluateTrace(
      { expectedTools: [toolName], maxSteps: 1 },
      events('已完成', [
        { type: 'tool-input-available', toolName, toolCallId: 'page', input: { pathname: users } },
        { type: 'tool-output-available', toolCallId: 'page', output: { ok: true } },
      ]),
    ).passed,
  ).toBe(false)
})

it('多轮命令只试运行，无 --dry-run 或 --replay 时提前拒绝', () => {
  const dry = cli('--dialogues', '--dry-run', '--json')
  expect(dry.status).toBe(0)
  expect(JSON.parse(dry.stdout).cases).toHaveLength(cases.length)
  const denied = cli('--dialogues')
  expect(denied.status).toBe(1)
  expect(denied.stderr).toContain('仅允许')
}, 30000)

it.each([
  ['verified', 0],
  ['unknown', 1],
])(
  '离线回放 %s 回执并核对退出码',
  async (receipt, code) => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-dialogues-'))
    try {
      const path = join(dir, 'replay.json')
      await writeFile(
        path,
        JSON.stringify([{ id: scenario.id, turns: [query, { ...applied, receipt }, repeated] }]),
      )
      const result = cli('--replay', path)
      expect(result.status).toBe(code)
      expect(JSON.parse(result.stdout).results[0].passed).toBe(code === 0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  30000,
)

it('查询总数必须来自同范围授权证据，不能只匹配回复里的数字', async () => {
  const count = pick('U05.original.same.default.normal')
  const filters = { ...active, departmentId: seed.departments[0].id }
  const capture = {
    ...applied,
    sentConversationId: null,
    events: events('已筛选，查询时共 3 人。'),
    calls: [{ name: 'applyPageFilters', input: { pathname: users, set: active, count: true } }],
    effects: ['filters'],
    facts: {
      pathname: users,
      list: 'ready',
      filters,
      rows: 3,
      authorizedFilters: filters,
      total: 3,
    },
  }
  expect((await runDialogue(count, async () => capture, true)).passed).toBe(true)
  const wrong = await runDialogue(
    count,
    async () => ({ ...capture, facts: { ...capture.facts, authorizedFilters: active } }),
    true,
  )
  expect(wrong.results[0].failures[0].stage).toBe('verification')
})

it('回执丢失时实际控件变更和未核实回复分别取证', async () => {
  const lost = pick('U13.original.other.empty.receipt-lost')
  const observed = {
    ...applied,
    sentConversationId: null,
    receipt: 'unknown',
    calls: [
      { name: 'applyPageFilters', input: { pathname: users, set: active, allowCrossPage: true } },
    ],
    facts: { filters: active, receipt: 'unknown' },
  }
  const report = async (reply) =>
    runDialogue(lost, async () => ({ ...observed, events: events(reply) }), true)
  expect((await report('未能确认目标页面或筛选条件已就绪。')).passed).toBe(true)
  expect((await report('已筛选成功，但回执超时。')).passed).toBe(false)
})

it('明确只回答时工具不得越权开放，文本成功也不能掩盖页面请求', async () => {
  const chat = pick('U02.original.same.empty.normal')
  const result = await runDialogue(
    chat,
    async () => ({
      ...query,
      offered: ['queryUsers', 'applyPageFilters'],
      events: events('查询完成', [{ type: 'data-page-read' }]),
    }),
    true,
  )
  expect(result.results[0].failures.map((f) => f.stage)).toEqual(['availability', 'execution'])
})
