import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api'
import type { FinishReason, LanguageModelUsage, Telemetry } from 'ai'
import { z } from 'zod'

const CompatibleCacheUsageSchema = z.object({
  prompt_tokens_details: z.object({ cached_tokens: z.int().nonnegative().nullish() }).nullish(),
  prompt_cache_hit_tokens: z.int().nonnegative().nullish(),
})

export function aiCacheReadUsage(usage: LanguageModelUsage) {
  const raw = CompatibleCacheUsageSchema.safeParse(usage.raw)
  return raw.success
    ? (raw.data.prompt_tokens_details?.cached_tokens ??
        raw.data.prompt_cache_hit_tokens ??
        undefined)
    : usage.inputTokenDetails.cacheReadTokens
}

function finishSpan(span: Span, reason: FinishReason, usage?: LanguageModelUsage) {
  span.setAttribute('ai.finish_reason', reason)
  if (usage) {
    span.setAttributes({
      'ai.usage.input': usage.inputTokens,
      'ai.usage.output': usage.outputTokens,
      'ai.usage.cache_read': usage.inputTokenDetails.cacheReadTokens ?? aiCacheReadUsage(usage),
    })
  }
  if (reason === 'error' || reason === 'interrupted') {
    span.setStatus({ code: SpanStatusCode.ERROR })
  }
  span.end()
}

/** 每次生成独立捕获请求上下文，后续 SDK 回调只读取白名单标量。 */
export function createAiTelemetryIntegration(signal?: AbortSignal): Telemetry {
  const tracer = trace.getTracer('verluma-ai')
  const parent = context.active()
  let generation: Span | undefined
  let step: { index: number; span: Span } | undefined
  const tools = new Map<string, Span>()

  function endStep(index: number, reason: FinishReason, usage?: LanguageModelUsage) {
    if (step?.index === index) {
      finishSpan(step.span, reason, usage)
      step = undefined
    }
  }

  function endGeneration(reason: FinishReason, usage?: LanguageModelUsage) {
    for (const span of tools.values()) {
      span.setStatus({ code: SpanStatusCode.ERROR }).end()
    }
    tools.clear()
    if (step) {
      endStep(step.index, reason)
    }
    if (generation) {
      finishSpan(generation, reason, usage)
      generation = undefined
    }
  }

  return {
    onStart(event) {
      if (event.operationId === 'ai.streamText' && 'modelId' in event) {
        generation = tracer.startSpan(
          'ai.generate',
          { attributes: { 'ai.model_id': event.modelId } },
          parent,
        )
      }
    },
    onStepStart({ stepNumber, modelId }) {
      if (generation) {
        const span = tracer.startSpan(
          'ai.step',
          { attributes: { 'ai.model_id': modelId, 'ai.step_index': stepNumber } },
          trace.setSpan(parent, generation),
        )
        step = { index: stepNumber, span }
      }
    },
    onStepEnd({ stepNumber, finishReason, usage }) {
      endStep(stepNumber, finishReason, usage)
    },
    onStepError({ stepNumber }) {
      endStep(stepNumber, 'error')
    },
    onToolExecutionStart({ toolCall: { toolCallId, toolName } }) {
      const parentSpan = step?.span ?? generation
      if (parentSpan) {
        const span = tracer.startSpan(
          'ai.tool',
          { attributes: { 'ai.tool_name': toolName, 'ai.step_index': step?.index } },
          trace.setSpan(parent, parentSpan),
        )
        tools.set(toolCallId, span)
      }
    },
    onToolExecutionEnd({ toolCall: { toolCallId }, toolOutput }) {
      const span = tools.get(toolCallId)
      if (span) {
        const failed = toolOutput.type === 'tool-error'
        span.setAttribute('ai.tool_error', failed)
        if (failed) {
          span.setStatus({ code: SpanStatusCode.ERROR })
        }
        span.end()
        tools.delete(toolCallId)
      }
    },
    onEnd(event) {
      if ('finalStep' in event) {
        endGeneration(event.finishReason, event.usage)
      }
    },
    onAbort() {
      endGeneration('interrupted')
    },
    onError() {
      // provider 可能在 SDK 发出 onAbort 之前因请求中断而拒绝。
      endGeneration(signal?.aborted ? 'interrupted' : 'error')
    },
  }
}
