import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  extractReasoningMiddleware,
  isStepCount,
  type StopCondition,
  simulateReadableStream,
  streamText,
  wrapLanguageModel,
  type GenerateTextOnStepEndCallback,
  type LanguageModel,
  type ModelMessage,
  type PrepareStepFunction,
  type ToolSet,
} from 'ai'
import { Context, Layer, Redacted } from 'effect'

import type { AiReasoningEffort } from '@verluma/contract'

import { isDeepSeekReasoningModel, type AiModelConfig, type AiEnv } from './ai-env.ts'
import { createAiTelemetryIntegration } from './ai-telemetry.ts'

export { aiCacheReadUsage } from './ai-telemetry.ts'

type ProviderModel = Extract<LanguageModel, { specificationVersion: 'v4' }>
type ProviderCall = Parameters<ProviderModel['doStream']>[0]
type ProviderChunk =
  Awaited<ReturnType<ProviderModel['doStream']>>['stream'] extends ReadableStream<infer Chunk>
    ? Chunk
    : never

interface StubOptions {
  readonly onCall?: (id: string, call: ProviderCall) => void
  readonly reply?: (id: string, call: ProviderCall) => string
  readonly delayMs?: (id: string, call: ProviderCall) => number | undefined
  readonly doStream?: (id: string, call: ProviderCall) => ReturnType<ProviderModel['doStream']>
}

function makeStub(config: AiModelConfig, options?: StubOptions): ProviderModel {
  return {
    specificationVersion: 'v4',
    provider: 'verluma-stub',
    modelId: config.model,
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error('模拟模型仅支持流式生成')),
    doStream: (call) => {
      options?.onCall?.(
        config.id,
        structuredClone({
          prompt: call.prompt,
          tools: call.tools,
          maxOutputTokens: call.maxOutputTokens,
        }),
      )
      if (options?.doStream) {
        return options.doStream(config.id, call)
      }
      const lastUser = call.prompt.findLast(({ role }) => role === 'user')
      const text =
        lastUser?.role === 'user'
          ? lastUser.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
          : ''
      const chunks: ProviderChunk[] = [{ type: 'stream-start', warnings: [] }]
      const latest = call.prompt.at(-1)
      const command = /^\/tool ([A-Za-z]+)(?: ([^\n]+))?/.exec(text)
      const dictTask =
        (call.tools?.length === 1 || /订单状态|record_status|order_status/.test(text)) &&
        call.tools?.some((tool) => tool.type === 'function' && tool.name === 'inspectDictionary')
      const selectionTask =
        /选中.*研发中心.*停用/.test(text) &&
        call.tools?.some((tool) => tool.type === 'function' && tool.name === 'selectDisabledUsers')
      const toolName =
        command?.[1] ??
        (selectionTask
          ? 'selectDisabledUsers'
          : dictTask
            ? 'inspectDictionary'
            : /查.*用户/.test(text)
              ? 'queryUsers'
              : undefined)
      const invoke =
        latest?.role === 'user' &&
        call.tools?.some((tool) => tool.type === 'function' && tool.name === toolName)
      if (config.supportsReasoning) {
        chunks.push(
          { type: 'reasoning-start', id: 'reasoning' },
          { type: 'reasoning-delta', id: 'reasoning', delta: '核对查询条件和可用工具。' },
          { type: 'reasoning-end', id: 'reasoning' },
        )
      }
      if (invoke && toolName) {
        chunks.push({
          type: 'tool-call',
          toolCallId: 'stub-read',
          toolName,
          input:
            command?.[2] ??
            (selectionTask
              ? JSON.stringify({ departmentName: '研发中心' })
              : dictTask
                ? JSON.stringify({
                    code: text.includes('record_status')
                      ? 'record_status'
                      : /订单状态|order_status/.test(text)
                        ? 'order_status'
                        : null,
                    name: text.includes('订单状态')
                      ? '订单状态'
                      : (/order status/i.exec(text)?.[0] ?? null),
                    prefill: /填|草稿|fill|draft/i.test(text),
                  })
                : '{}'),
        })
      } else {
        chunks.push(
          { type: 'text-start', id: 'answer' },
          {
            type: 'text-delta',
            id: 'answer',
            delta:
              options?.reply?.(config.id, call) ??
              (latest?.role === 'tool' ? '已完成查询，请查看结果卡片。' : '已收到你的问题。'),
          },
          { type: 'text-end', id: 'answer' },
        )
      }
      chunks.push({
        type: 'finish',
        finishReason: { unified: invoke ? 'tool-calls' : 'stop', raw: undefined },
        usage: {
          inputTokens: { total: 32, noCache: 32, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 12, text: 12, reasoning: undefined },
        },
      })
      const stream = simulateReadableStream({
        chunks,
        initialDelayInMs:
          options?.delayMs?.(config.id, call) ?? (text.startsWith('/abort') ? 500 : null),
        chunkDelayInMs: null,
      })
      return Promise.resolve({ stream })
    },
  }
}

function createProvider(config: AiModelConfig, stub?: StubOptions) {
  if (config.provider === 'stub') {
    return makeStub(config, stub)
  }
  if (!config.baseUrl || !config.apiKey) {
    throw new Error('AI 模型缺少启动期验证的端点或凭证')
  }
  const provider = createOpenAICompatible({
    name: config.provider,
    baseURL: config.baseUrl,
    apiKey: Redacted.value(config.apiKey),
    includeUsage: true,
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  })
  const model = provider.chatModel(config.model)
  return config.reasoningTag
    ? wrapLanguageModel({
        model,
        middleware: extractReasoningMiddleware({ tagName: config.reasoningTag }),
      })
    : model
}

type StreamTextOptions = Parameters<typeof streamText<ToolSet>>[0]

interface AiGeneration {
  readonly model: AiModelConfig
  readonly reasoningEffort?: AiReasoningEffort
  readonly instructions: string
  readonly messages: ModelMessage[]
  readonly tools: ToolSet
  readonly signal: AbortSignal
  readonly prepareStep: PrepareStepFunction<ToolSet>
  readonly stopWhen?: StopCondition<ToolSet>
  readonly onStepEnd: GenerateTextOnStepEndCallback<ToolSet>
  readonly onStepError?: StreamTextOptions['onStepError']
  readonly onAbort?: StreamTextOptions['onAbort']
  readonly onError?: StreamTextOptions['onError']
  readonly telemetry?: boolean
}

export interface AiServiceShape {
  readonly resolveModel: (id?: string) => AiModelConfig | undefined
  readonly listPublicModels: () => {
    id: string
    label: string
    providerName: string
    contextWindowTokens?: number
    supportsReasoning: boolean
    supportsReasoningEffort?: boolean
    supportsPredictions?: boolean
    supportsTools: boolean
    isDefault: boolean
  }[]
  readonly generate: (input: AiGeneration) => ReturnType<typeof streamText<ToolSet>>
}

export function createAiService(
  env: Pick<AiEnv, 'aiModels' | 'AI_DEFAULT_MODEL' | 'AI_MAX_STEPS'> & {
    AI_PREDICTION_MODEL?: string
  },
  stub?: StubOptions,
): AiServiceShape {
  const models = new Map(
    env.aiModels.map((config) => [
      config.id,
      {
        config,
        provider: createProvider(config, stub),
      },
    ]),
  )
  const predictionPolicy =
    env.AI_PREDICTION_MODEL && models.get(env.AI_PREDICTION_MODEL)?.config.egressPolicyId
  return {
    resolveModel: (id = env.AI_DEFAULT_MODEL) => models.get(id)?.config,
    listPublicModels: () =>
      env.aiModels.map((config) => ({
        id: config.id,
        label: config.label,
        providerName: config.providerName,
        contextWindowTokens: config.contextWindowTokens,
        supportsReasoning: config.supportsReasoning,
        ...(isDeepSeekReasoningModel(config.model, config.baseUrl) && {
          supportsReasoningEffort: true,
        }),
        ...(config.egressPolicyId === predictionPolicy && { supportsPredictions: true }),
        supportsTools: config.supportsTools,
        isDefault: config.id === env.AI_DEFAULT_MODEL,
      })),
    generate: ({
      model,
      reasoningEffort,
      instructions,
      messages,
      tools,
      signal,
      prepareStep,
      stopWhen,
      onStepEnd,
      onStepError,
      onAbort,
      onError,
      telemetry = true,
    }) => {
      const registered = models.get(model.id)
      if (!registered || registered.config !== model) {
        throw new Error('AI 模型未在当前服务注册')
      }
      const providerKey =
        model.provider === 'openai-compatible' ? 'openaiCompatible' : model.provider
      const thinkingOptions =
        isDeepSeekReasoningModel(model.model, model.baseUrl) &&
        reasoningEffort &&
        (reasoningEffort === 'off'
          ? { thinking: { type: 'disabled' } }
          : { thinking: { type: 'enabled' }, reasoningEffort })
      return streamText({
        model: registered.provider,
        providerOptions: thinkingOptions ? { [providerKey]: thinkingOptions } : undefined,
        instructions,
        messages,
        tools,
        abortSignal: signal,
        prepareStep,
        onStepEnd,
        onStepError,
        onAbort,
        onError:
          onError ??
          (() => {
            // SDK 默认打印原始异常，可能包含请求或响应正文。流仍向调用方发出错误分片。
            // oxlint-disable-next-line no-console -- 调用方未提供错误观察器时只记录固定诊断信息
            console.error('AI 模型流生成失败')
          }),
        telemetry: {
          isEnabled: telemetry,
          recordInputs: false,
          recordOutputs: false,
          integrations: telemetry ? [createAiTelemetryIntegration(signal)] : [],
        },
        maxOutputTokens: model.maxOutputTokens,
        stopWhen: stopWhen
          ? [isStepCount(env.AI_MAX_STEPS), stopWhen]
          : isStepCount(env.AI_MAX_STEPS),
        maxRetries: 0,
        include: { requestBody: false },
      })
    },
  }
}

export class AiService extends Context.Service<AiService, AiServiceShape>()(
  '@verluma/api/AiService',
) {
  static layer(env: AiEnv) {
    return Layer.sync(AiService, () => createAiService(env))
  }
}
