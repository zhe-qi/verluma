import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { simulateReadableStream } from 'ai'
import { afterEach, expect, it, vi } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import { createAiService } from './ai.layer.ts'
import { parseAiEnv } from './env.ts'

afterEach(() => vi.unstubAllGlobals())
type GenerationInput = Parameters<ReturnType<typeof createAiService>['generate']>[0]

async function stubGeneration(options?: Parameters<typeof createAiService>[1]) {
  const base = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
  const ai = createAiService(
    parseAiEnv({ ...base, AI_PROVIDER: 'stub', AI_MODEL: 'stub-model' }),
    options,
  )
  const model = ai.resolveModel()
  if (!model) {
    throw new Error('缺少模拟模型配置')
  }
  return {
    generate: ai.generate,
    input: {
      model,
      instructions: '简短回答',
      messages: [{ role: 'user', content: '你好' }],
      tools: {},
      signal: new AbortController().signal,
      prepareStep: () => undefined,
      onStepEnd: vi.fn<GenerationInput['onStepEnd']>(),
    } satisfies GenerationInput,
  }
}

it.each([undefined, 'off', 'low', 'high', 'max'] as const)(
  '按配置发送 DeepSeek 思考模式与深度 %s',
  async (reasoningEffort) => {
    const base = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
    const ai = createAiService(
      parseAiEnv({
        ...base,
        AI_PROVIDER: 'openai-compatible',
        AI_BASE_URL: 'https://api.deepseek.com',
        AI_API_KEY: 'test-key',
        AI_MODEL: 'deepseek-flash',
      }),
    )
    const model = ai.resolveModel()
    expect(model).toBeDefined()
    if (!model) {
      return
    }
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const result = ai.generate({
      model,
      reasoningEffort,
      instructions: '简短回答',
      messages: [{ role: 'user', content: '你好' }],
      tools: {},
      signal: new AbortController().signal,
      prepareStep: () => undefined,
      onStepEnd: () => undefined,
    })
    await result.consumeStream()

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://api.deepseek.com/chat/completions',
      expect.objectContaining({ body: expect.any(String) }),
    )
    const requestBody = fetchMock.mock.calls[0]?.[1]?.body
    if (typeof requestBody !== 'string') {
      throw new Error('模型请求缺少 JSON 请求体')
    }
    const body = JSON.parse(requestBody)
    expect(body.thinking).toEqual(
      reasoningEffort ? { type: reasoningEffort === 'off' ? 'disabled' : 'enabled' } : undefined,
    )
    expect(body.reasoning_effort).toBe(reasoningEffort === 'off' ? undefined : reasoningEffort)
  },
)

it('provider 拒绝时透传步级异常和流级异常，结束两个错误 Span', async () => {
  const rawError = new Error('private-provider-error')
  const { generate, input } = await stubGeneration({ doStream: () => Promise.reject(rawError) })
  const onStepError = vi.fn<NonNullable<GenerationInput['onStepError']>>()
  const onError = vi.fn<NonNullable<GenerationInput['onError']>>()
  const onAbort = vi.fn<NonNullable<GenerationInput['onAbort']>>()
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  expect(trace.setGlobalTracerProvider(provider)).toBe(true)
  try {
    await generate({ ...input, onStepError, onError, onAbort }).consumeStream()
    expect(onStepError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stepNumber: 0, error: rawError }),
    )
    expect(onError).toHaveBeenCalledExactlyOnceWith({ error: rawError })
    expect(onAbort).not.toHaveBeenCalled()
    expect(input.onStepEnd).not.toHaveBeenCalled()
    await provider.forceFlush()
    const spans = exporter.getFinishedSpans()
    expect(spans.map(({ name }) => name).sort()).toEqual(['ai.generate', 'ai.step'])
    for (const span of spans) {
      expect(span.status).toEqual({ code: SpanStatusCode.ERROR })
      expect(span.attributes['ai.finish_reason']).toBe('error')
      expect(JSON.stringify(span.attributes)).not.toContain(rawError.message)
      expect(span.events).toEqual([])
    }
  } finally {
    trace.disable()
    await provider.shutdown()
  }
})

it.each([false, true])(
  '中断时透传 onAbort 并结束 Span（provider 拒绝：%s）',
  async (rejectOnAbort) => {
    const controller = new AbortController()
    const { generate, input } = await stubGeneration({
      onCall: () => controller.abort(new DOMException('private-abort-reason', 'AbortError')),
      ...(rejectOnAbort && { doStream: () => Promise.reject(controller.signal.reason) }),
    })
    const onAbort = vi.fn<NonNullable<GenerationInput['onAbort']>>()
    const onStepError = vi.fn<NonNullable<GenerationInput['onStepError']>>()
    const onError = vi.fn<NonNullable<GenerationInput['onError']>>()
    const exporter = new InMemorySpanExporter()
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    })
    expect(trace.setGlobalTracerProvider(provider)).toBe(true)
    try {
      await generate({
        ...input,
        signal: controller.signal,
        onAbort,
        onStepError,
        onError,
      }).consumeStream()
      expect(onAbort).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          callId: expect.any(String),
          steps: [],
          reason: controller.signal.reason,
        }),
      )
      expect(onStepError).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(input.onStepEnd).not.toHaveBeenCalled()
      await provider.forceFlush()
      const spans = exporter.getFinishedSpans()
      expect(spans.map(({ name }) => name).sort()).toEqual(['ai.generate', 'ai.step'])
      for (const span of spans) {
        expect(span.status).toEqual({ code: SpanStatusCode.ERROR })
        expect(span.attributes['ai.finish_reason']).toBe('interrupted')
        expect(JSON.stringify(span.attributes)).not.toContain('private-abort-reason')
      }
    } finally {
      trace.disable()
      await provider.shutdown()
    }
  },
)

it('provider 流错误仍完成当前步，默认日志只带固定诊断', async () => {
  const rawError = new Error('private-provider-chunk')
  const { generate, input } = await stubGeneration({
    doStream: async () => ({
      stream: simulateReadableStream({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'error', error: rawError },
        ],
      }),
    }),
  })
  const onStepError = vi.fn<NonNullable<GenerationInput['onStepError']>>()
  const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    const generation = generate({ ...input, onStepError })
    await generation.consumeStream()
    expect(input.onStepEnd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ finishReason: 'error' }),
    )
    expect(onStepError).not.toHaveBeenCalled()
    expect(logger).toHaveBeenCalledExactlyOnceWith('AI 模型流生成失败')
  } finally {
    logger.mockRestore()
  }
})

it('显式关闭遥测时不导出 Span', async () => {
  const { generate, input } = await stubGeneration()
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  expect(trace.setGlobalTracerProvider(provider)).toBe(true)
  try {
    const generation = generate({ ...input, telemetry: false })
    await generation.consumeStream()
    expect(await generation.text).toBe('已收到你的问题。')
    expect(input.onStepEnd).toHaveBeenCalledTimes(1)
    await provider.forceFlush()
    expect(exporter.getFinishedSpans()).toEqual([])
  } finally {
    trace.disable()
    await provider.shutdown()
  }
})
