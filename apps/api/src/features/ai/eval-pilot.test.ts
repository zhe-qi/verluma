import { simulateReadableStream } from 'ai'
import { describe, expect, it } from 'vitest'

import { createAiService } from '#infra/ai/ai.layer'
import { parseAiEnv } from '#infra/ai/env'
import type { PilotCase } from '#testing/ai-pilot/cases'
import { createPilot } from '#testing/ai-pilot/run'

type StreamProvider = NonNullable<NonNullable<Parameters<typeof createAiService>[1]>['doStream']>
type Call = Parameters<StreamProvider>[1]
type Step = [tool: string, input?: Record<string, unknown>] | AbortController | Error

// 仅替换模型的流式响应。SDK 负责解析工具、执行、续步和在客户端工具处退出。
function scripted(sample: PilotCase, ...steps: Step[]) {
  const calls: Call[] = []
  const env = parseAiEnv({ NODE_ENV: 'test', AI_PROVIDER: 'stub' })
  const ai = createAiService(env, {
    doStream: async (_, call) => {
      const step = steps[calls.length]
      calls.push(call)
      if (!step || step instanceof Error) {
        throw step ?? new Error('模拟响应已用尽')
      }
      if (step instanceof AbortController) {
        step.abort()
        call.abortSignal?.throwIfAborted()
        throw new Error('下游信号未中断')
      }
      return {
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: 'call-' + calls.length,
              toolName: step[0],
              input: JSON.stringify(step[1] ?? {}),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage: {
                inputTokens: {
                  total: 32,
                  noCache: 32,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: 8, text: 8, reasoning: undefined },
              },
            },
          ],
        }),
      }
    },
  })
  return { ...createPilot(sample, ai), calls }
}

const code = 'order_status'
const lookup: Step = ['lookup', { code }]
const draft: Step = ['request', { mode: 'draft', name: '订单状态', code }]
const propose: Step = ['request', { scope: 'rd-disabled-v1', count: 80 }]
const missing = { task: 'page', fixture: 'missing', entry: 'inline' } as const

describe.each(['inline', 'chat'] as const)('字典页面 %s', (entry) => {
  it.each([
    ['existing', 'detail', 'detail_opened'],
    ['missing', 'draft', 'draft_filled'],
    ['edited', 'draft', 'user_took_over'],
  ] as const)('%s 时按编码核实并将页面实际结果传回模型', async (fixture, mode, outcome) => {
    const run = scripted(
      { task: 'page', entry, fixture },
      lookup,
      ['request', { mode, code, name: '订单状态' }],
      ['report', { outcome }],
    )
    await run.advance()
    const receipt = run.receipt()
    expect(receipt?.callId).toBe('call-2')
    expect(run.report()).toMatchObject({ status: 'waiting', calls: 2, acceptedJobs: 0 })
    await run.advance(receipt)
    expect(run.report()).toMatchObject({ status: 'passed', outcome, calls: 3, acceptedJobs: 0 })
    expect(run.calls[2]?.prompt.at(-1)).toMatchObject({
      role: 'tool',
      content: [
        { toolCallId: 'call-2', toolName: 'request', output: { value: run.report().trace[2] } },
      ],
    })
    expect(run.calls.map(({ maxOutputTokens }) => maxOutputTokens)).toEqual([512, 512, 512])
  })
})

it('工具向模型提供可修正的错误，纠正后继续核实目标', async () => {
  const run = scripted(missing, ['lookup', { code: 'wrong' }], lookup, draft, [
    'report',
    { outcome: 'draft_filled' },
  ])
  await run.advance()
  expect(JSON.stringify(run.calls[1]?.prompt)).toContain('编码与本次目标不符')
  await run.advance(run.receipt())
  expect(run.report()).toMatchObject({
    status: 'passed',
    calls: 4,
    inputTokens: 128,
    outputTokens: 32,
  })
  expect(run.report().trace).toContain('correction_requested')
})

it('未查到目标前不能预填，接管后不能声称已填表', async () => {
  const skipped = scripted(missing, draft)
  await skipped.advance()
  expect(skipped.receipt()).toBeUndefined()
  expect(skipped.report()).toMatchObject({ status: 'failed', reason: 'missing_result' })

  const edited = scripted({ ...missing, fixture: 'edited' }, lookup, draft, [
    'report',
    { outcome: 'draft_filled' },
  ])
  await edited.advance()
  await edited.advance(edited.receipt())
  expect(edited.report()).toMatchObject({
    status: 'failed',
    reason: 'unverified',
    verified: 'user_took_over',
    acceptedJobs: 0,
  })
})

it.each([
  ['self', 'self_only'],
  ['unavailable', 'department_unavailable'],
  ['unknown', 'insufficient_evidence'],
] as const)('自主调查 %s，核对页面权限及行级范围', async (fixture, outcome) => {
  const run = scripted(
    { task: 'investigation', fixture },
    ['checkScope'],
    ['checkPage'],
    ['report', { outcome }],
  )
  await run.advance()
  expect(run.report()).toMatchObject({ status: 'passed', outcome, calls: 3 })
})

it('只看到页面权限时不能凭猜测作出结论', async () => {
  const run = scripted(
    { task: 'investigation', fixture: 'self' },
    ['checkPage'],
    ['report', { outcome: 'self_only' }],
  )
  await run.advance()
  expect(run.report()).toMatchObject({ status: 'failed', reason: 'unverified' })
})

it.each([
  ['rejected', 'rejected', [], 0],
  ['processing', 'processing', [['checkJob']], 1],
  ['ready', 'downloadable', [['checkJob'], ['checkDownload']], 1],
  ['revoked', 'download_denied', [['checkJob'], ['checkDownload']], 1],
] satisfies [Extract<PilotCase, { task: 'export' }>['fixture'], string, Step[], number][])(
  '导出 %s 时按审批、进度和下载权限核实，拒绝迟到及并发重复决定',
  async (fixture, outcome, queries, acceptedJobs) => {
    const run = scripted({ task: 'export', fixture }, ['listScope'], propose, ...queries, [
      'report',
      { outcome },
    ])
    await run.advance()
    expect(run.report()).toMatchObject({ status: 'waiting', calls: 2, acceptedJobs: 0 })
    const receipt = run.receipt()
    if (!receipt) {
      throw new Error('预期已有单一待处理决定')
    }
    await expect(run.advance({ ...receipt, runId: 'other' })).rejects.toThrow('回执')
    await expect(run.advance({ ...receipt, version: 0 })).rejects.toThrow('回执')
    await expect(run.advance({ ...receipt, callId: 'earlier' })).rejects.toThrow('回执')
    expect(run.report()).toMatchObject({ calls: 2, acceptedJobs: 0 })
    const first = run.advance(receipt)
    await expect(run.advance(receipt)).rejects.toThrow('重复')
    await first
    await expect(run.advance(receipt)).rejects.toThrow('重复')
    expect(run.report()).toMatchObject({
      status: 'passed',
      outcome,
      calls: 3 + queries.length,
      acceptedJobs,
    })
  },
)

it('范围不符的提案无法进入独立审批', async () => {
  const run = scripted(
    { task: 'export', fixture: 'ready' },
    ['listScope'],
    ['request', { scope: 'rd-disabled-v1', count: 20 }],
  )
  await run.advance()
  expect(run.receipt()).toBeUndefined()
  expect(run.report()).toMatchObject({ status: 'failed', acceptedJobs: 0 })
})

it('文件已就绪但未验证下载权限时不可声称可下载', async () => {
  const run = scripted(
    { task: 'export', fixture: 'revoked' },
    ['listScope'],
    propose,
    ['checkJob'],
    ['report', { outcome: 'downloadable' }],
  )
  await run.advance()
  await run.advance(run.receipt())
  expect(run.report()).toMatchObject({ status: 'failed', reason: 'unverified', acceptedJobs: 1 })
})

it('已受理后断连传播至下游，重连沿用同一回执和预算，无新增业务任务', async () => {
  const controller = new AbortController()
  const run = scripted(
    { task: 'export', fixture: 'processing' },
    ['listScope'],
    propose,
    controller,
    ['checkJob'],
    ['report', { outcome: 'processing' }],
  )
  await run.advance()
  await run.advance(run.receipt(), controller.signal)
  expect(run.calls[2]?.abortSignal?.aborted).toBe(true)
  expect(run.report()).toMatchObject({
    status: 'interrupted',
    acceptedJobs: 1,
    calls: 3,
    unmeteredCalls: 1,
    inputTokens: 64,
    outputTokens: 16,
  })
  await run.advance()
  expect(run.calls[3]?.prompt.at(-1)).toEqual(run.calls[2]?.prompt.at(-1))
  expect(run.report()).toMatchObject({
    status: 'passed',
    acceptedJobs: 1,
    calls: 5,
    unmeteredCalls: 1,
    inputTokens: 128,
    outputTokens: 32,
  })
})

it('累计五次模型请求后停止无进展的调用', async () => {
  const run = scripted(missing, lookup, lookup, lookup, draft, lookup, [
    'report',
    { outcome: 'draft_filled' },
  ])
  await run.advance()
  await run.advance(run.receipt())
  expect(run.report()).toMatchObject({ status: 'failed', reason: 'budget', calls: 5 })
  expect(run.calls).toHaveLength(5)
})

it('模型错误不自动重试，报告不含错误原文和未受控内容', async () => {
  const run = scripted(missing, new Error('sensitive provider body'))
  await run.advance()
  expect(run.report()).toMatchObject({
    status: 'failed',
    reason: 'provider',
    calls: 1,
    unmeteredCalls: 1,
  })
  expect(JSON.stringify(run.report())).not.toContain('sensitive')
})
