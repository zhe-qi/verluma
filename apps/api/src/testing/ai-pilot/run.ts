import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { tool, type ModelMessage } from 'ai'
import sdk from 'ai/package.json' with { type: 'json' }
import { z } from 'zod'

import { createAiService, type AiServiceShape } from '#infra/ai/ai.layer'
import { parseAiEnv } from '#infra/ai/env'

import { createFixture, type PilotCase } from './cases.ts'

const samples = [
  { task: 'page', entry: 'inline', fixture: 'missing' },
  { task: 'investigation', fixture: 'self' },
  { task: 'export', fixture: 'ready' },
] as const satisfies PilotCase[]
const maxCalls = 5
const maxOutputTokens = 512
const maxActiveMs = 60_000
const toolFailure = z.object({ error: z.string() })

type Status = 'idle' | 'running' | 'waiting' | 'interrupted' | 'failed' | 'passed'
type Receipt = { runId: string; callId: string; version: number }

/** 每个样本在单独的内存中推进。仅测试端能模拟页面和审批，永远不连接业务库。 */
export function createPilot(sample: PilotCase, ai: AiServiceShape) {
  const model = ai.resolveModel()
  if (!model?.supportsTools) {
    throw new Error('试点需要支持工具调用的默认模型')
  }
  const fixture = createFixture(sample)
  const reportSchema = z.strictObject({ outcome: z.enum(fixture.outcomes) })
  const tools = {
    ...fixture.tools,
    report: tool({
      description: '有完整证据后报告最终结论。列举的结果仅在有相应证据时可选。',
      inputSchema: reportSchema,
    }),
  }
  const runId = randomUUID()
  const trace: string[] = []
  const messages: ModelMessage[] = [...fixture.messages]
  let pending:
    | (Receipt & { resolve: () => string; input: Record<string, number | string> })
    | undefined
  let status: Status = 'idle'
  let reason: string | undefined
  let outcome: string | undefined
  let calls = 0
  let settled = 0
  let inputTokens = 0
  let outputTokens = 0
  let activeMs = 0
  let firstOutputMs: number | null = null

  const report = () => ({
    sample,
    model: model.model,
    status,
    reason,
    outcome,
    verified: fixture.evidence(),
    acceptedJobs: fixture.writes?.() ?? 0,
    trace: [...trace],
    calls,
    unmeteredCalls: calls - settled,
    inputTokens,
    outputTokens,
    cost: null,
    activeMs: Math.round(activeMs),
    firstOutputMs,
  })
  const fail = (code: string) => {
    status = 'failed'
    reason = code
    pending = undefined
  }
  const advance = async (receipt?: Receipt, signal?: AbortSignal) => {
    if (status === 'waiting' && pending) {
      if (
        receipt?.runId !== runId ||
        receipt.version !== pending.version ||
        receipt.callId !== pending.callId
      ) {
        throw new Error('回执与等待状态不符')
      }
      // 回执只作关联，审批决定和页面执行结果由独立模拟端给出。
      const { callId: toolCallId, input, resolve } = pending
      pending = undefined
      const value = resolve()
      trace.push(value)
      messages.push(
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId, toolName: 'request', input }],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId,
              toolName: 'request',
              output: { type: 'text', value },
            },
          ],
        },
      )
    } else if (receipt || (status !== 'idle' && status !== 'interrupted')) {
      throw new Error('本次执行不可重复推进')
    }
    if (calls >= maxCalls || activeMs >= maxActiveMs) {
      fail('budget')
      return
    }

    status = 'running'
    const started = performance.now()
    const timeout = AbortSignal.timeout(Math.ceil(maxActiveMs - activeMs))
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
    const provider = { failed: false }
    const onError = () => {
      provider.failed = true
    }
    const stream = ai.generate({
      model,
      messages,
      tools,
      instructions:
        '用提供的工具核实用户目标，只调用工具。每步一个调用。若有 request 工具，先取得证据，再请求并等待回执，不得重复提出。最后单独调用 report，不用文字代替。',
      signal: abort,
      telemetry: false,
      reasoningEffort: 'off',
      prepareStep: () => {
        abort.throwIfAborted()
        calls++
        return { maxOutputTokens: Math.min(maxOutputTokens, model.maxOutputTokens) }
      },
      stopWhen: () => calls >= maxCalls || abort.aborted || provider.failed,
      onStepEnd: (step) => {
        const { usage, toolCalls, performance: timing } = step
        inputTokens += usage.inputTokens ?? 0
        outputTokens += usage.outputTokens ?? 0
        if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
          settled++
        }
        if (timing.timeToFirstOutputMs != null) {
          firstOutputMs ??= Math.round(timing.timeToFirstOutputMs)
        }
        if (abort.aborted) {
          return
        }
        for (const call of toolCalls) {
          trace.push(
            !call.invalid && Object.hasOwn(tools, call.toolName) ? call.toolName : 'invalid',
          )
        }
        if (step.toolResults.some(({ output }) => toolFailure.safeParse(output).success)) {
          trace.push('correction_requested')
        }
        const call = toolCalls[0]
        if (!call || call.invalid || call.providerExecuted || toolCalls.length !== 1) {
          return
        }
        if (call.toolName === 'request') {
          const action = fixture.pause?.(call.input)
          if (action) {
            pending = { ...action, runId, callId: call.toolCallId, version: calls }
          }
        }
        if (call.toolName === 'report') {
          outcome = reportSchema.parse(call.input).outcome
        }
      },
      onError,
    })
    await stream.consumeStream({ onError })
    activeMs += performance.now() - started
    if (timeout.aborted) {
      fail('timeout')
    } else if (abort.aborted) {
      trace.push('interrupted')
      status = 'interrupted'
    } else if (provider.failed) {
      fail('provider')
    } else if (outcome && outcome === fixture.evidence()) {
      status = 'passed'
    } else if (calls >= maxCalls && !outcome) {
      fail('budget')
    } else if (pending) {
      status = 'waiting'
    } else {
      fail(outcome ? 'unverified' : 'missing_result')
    }
  }
  return {
    advance,
    report,
    receipt: (): Receipt | undefined =>
      pending && { runId, callId: pending.callId, version: pending.version },
  }
}

async function main(args: string[]) {
  const selected = samples.filter(({ task }) => args.length === 1 || task === args[1])
  if (args[0] !== '--live' || args.length > 2 || !selected.length) {
    process.stderr.write('仅支持显式执行 --live [page|investigation|export]，可能产生模型费用。\n')
    process.exitCode = 2
    return
  }
  const env = parseAiEnv(process.env)
  const ai = createAiService(env)
  if (ai.resolveModel()?.provider === 'stub') {
    throw new Error('缺少真模型配置')
  }
  const limits = { maxCalls, maxOutputTokens, maxActiveMs, retries: 0 }
  for (const sample of selected) {
    const run = createPilot(sample, ai)
    // 同一时间只允许一个模型请求，按样本累计预算。
    // oxlint-disable-next-line no-await-in-loop
    await run.advance()
    const receipt = run.receipt()
    if (receipt) {
      // oxlint-disable-next-line no-await-in-loop
      await run.advance(receipt)
    }
    const result = run.report()
    process.stdout.write(JSON.stringify({ sdk: sdk.version, limits, ...result }) + '\n')
    if (result.status !== 'passed') {
      process.exitCode = 1
    }
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch(() => {
    // 上游异常和配置可能含有凭证，只记录固定诊断。
    process.stderr.write('试点启动或执行失败，请检查模型配置。\n')
    process.exitCode = 1
  })
}
