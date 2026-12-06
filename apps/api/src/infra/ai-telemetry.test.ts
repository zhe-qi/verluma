import { context, SpanStatusCode, trace } from '@opentelemetry/api'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  StackContextManager,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { isStepCount, simulateReadableStream, streamText, tool } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { expect, it } from 'vitest'
import { z } from 'zod'

import { createAiTelemetryIntegration } from './ai-telemetry.ts'

it('将生成、步骤和工具 Span 接到活跃请求，仅导出允许的标量', async () => {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
  expect(trace.setGlobalTracerProvider(provider)).toBe(true)
  expect(context.setGlobalContextManager(new StackContextManager().enable())).toBe(true)

  const errorText = 'private-tool-error'
  const messages = 'private-message'
  const instructions = 'private-instructions'
  const output = 'private-model-output'
  const argument = 'private-tool-argument'
  const toolResult = 'private-tool-result'
  const model = new MockLanguageModelV4({
    modelId: 'test-model',
    doStream: {
      stream: simulateReadableStream({
        initialDelayInMs: null,
        chunkDelayInMs: null,
        chunks: [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'text' },
          { type: 'text-delta', id: 'text', delta: output },
          { type: 'text-end', id: 'text' },
          {
            type: 'tool-call',
            toolCallId: 'successful-tool',
            toolName: 'lookup',
            input: JSON.stringify({ query: argument }),
          },
          {
            type: 'tool-call',
            toolCallId: 'failed-tool',
            toolName: 'unavailable',
            input: '{}',
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: undefined },
            usage: {
              inputTokens: { total: 32, noCache: 8, cacheRead: 24, cacheWrite: undefined },
              outputTokens: { total: 12, text: 12, reasoning: undefined },
            },
          },
        ],
      }),
    },
  })
  const lookup = (input: { query: string }) => `${toolResult} ${input.query}`
  const request = provider.getTracer('test-http').startSpan('POST /api/ai/chat')

  try {
    const generation = context.with(trace.setSpan(context.active(), request), () =>
      streamText({
        model,
        instructions,
        messages: [{ role: 'user', content: messages }],
        tools: {
          lookup: tool({ inputSchema: z.object({ query: z.string() }), execute: lookup }),
          unavailable: tool({
            inputSchema: z.object({}),
            execute: (): string => {
              throw new Error(errorText)
            },
          }),
        },
        stopWhen: isStepCount(1),
        telemetry: {
          integrations: [createAiTelemetryIntegration()],
          recordInputs: false,
          recordOutputs: false,
        },
      }),
    )
    await generation.consumeStream()
    expect(await generation.text).toBe(output)
    expect(await generation.toolResults).toEqual([
      expect.objectContaining({ output: `${toolResult} ${argument}` }),
    ])
    await provider.forceFlush()

    const spans = exporter.getFinishedSpans()
    expect(spans.map((span) => span.name).sort()).toEqual([
      'ai.generate',
      'ai.step',
      'ai.tool',
      'ai.tool',
    ])
    const generate = spans.find(({ name }) => name === 'ai.generate')
    const step = spans.find(({ name }) => name === 'ai.step')
    expect(generate?.parentSpanContext).toEqual(request.spanContext())
    expect(step?.parentSpanContext).toEqual(generate?.spanContext())
    const generationAttributes = {
      'ai.model_id': 'test-model',
      'ai.finish_reason': 'tool-calls',
      'ai.usage.input': 32,
      'ai.usage.output': 12,
      'ai.usage.cache_read': 24,
    }
    expect(generate?.attributes).toEqual(generationAttributes)
    expect(step?.attributes).toEqual({ ...generationAttributes, 'ai.step_index': 0 })
    const toolSpans = spans.filter(({ name }) => name === 'ai.tool')
    expect(toolSpans.map(({ parentSpanContext }) => parentSpanContext)).toEqual([
      step?.spanContext(),
      step?.spanContext(),
    ])
    expect(toolSpans.map(({ attributes }) => attributes)).toEqual(
      expect.arrayContaining([
        { 'ai.tool_name': 'lookup', 'ai.step_index': 0, 'ai.tool_error': false },
        { 'ai.tool_name': 'unavailable', 'ai.step_index': 0, 'ai.tool_error': true },
      ]),
    )
    expect(toolSpans.find(({ attributes }) => attributes['ai.tool_error'])?.status).toEqual({
      code: SpanStatusCode.ERROR,
    })
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe(request.spanContext().traceId)
      expect(span.instrumentationScope.name).toBe('verluma-ai')
      expect(span.events).toEqual([])
      expect(JSON.stringify(span.attributes)).not.toContain('private-')
    }
  } finally {
    request.end()
    context.disable()
    trace.disable()
    await provider.shutdown()
  }
})
