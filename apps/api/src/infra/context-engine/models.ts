import { BigDecimal } from 'effect'
import { z } from 'zod'

export const modelNames = Object.freeze({
  generate: 'deepseek-flash',
  embed: 'Qwen/Qwen3-Embedding-8B',
  rerank: 'Qwen/Qwen3-Reranker-8B',
} as const)

export const retrievalTarget = Object.freeze({
  embed: 'https://api.siliconflow.cn/v1/embeddings',
  rerank: 'https://api.siliconflow.cn/v1/rerank',
  encoder: modelNames.embed,
  dimensions: 1024,
  ranker: modelNames.rerank,
  pricingVersion: 'siliconflow-qwen3-8b-028-cny-v1',
} as const)

export const extractionTarget = Object.freeze({
  destination: 'https://api.deepseek.com/chat/completions',
  model: modelNames.generate,
  pricingVersion: 'deepseek-v4.1-flash-1214-peak-cny-v1',
  purpose: 'generate',
  policy: 'deepseek-extract-text-v1',
} as const)
export type Purpose = keyof typeof modelNames
export type Platform = 'deepseek' | 'siliconflow'

export interface TokenUsage {
  input: number
  cached: number
  output: number
}
export interface CallUsage extends TokenUsage {
  model: string
  purpose: Purpose
  costCny: string
  elapsedMs: number
}

/** 已结算时只带计量回执。未发送与已结算均无挂账，发出后计量不明则保留整笔预留。 */
export class ModelCallError extends Error {
  override readonly name = 'ModelCallError'
  readonly usage?: CallUsage
  readonly outstandingCny: string

  constructor(outstandingCny: string, usage?: CallUsage) {
    super(
      !usage && outstandingCny === '0'
        ? '模型输入无效、已取消或预算预留失败，未发送请求'
        : '指定模型调用或结果校验失败',
    )
    this.usage = usage
    this.outstandingCny = outstandingCny
  }
}

export interface ModelResult<T> {
  value: T
  usage: CallUsage
}
type Generator = (prompt: string, signal: AbortSignal) => Promise<ModelResult<string>>
export interface ModelProvider {
  readonly retrieval?: typeof retrievalTarget
  readonly extraction?: typeof extractionTarget
  generate?: Generator
  embed?: (input: readonly string[], signal: AbortSignal) => Promise<ModelResult<number[][]>>
  rerank?: (
    query: string,
    passages: readonly string[],
    signal: AbortSignal,
  ) => Promise<ModelResult<number[]>>
}

const retrievalIdentity = z.strictObject({
  encoder: z.literal(retrievalTarget.encoder),
  ranker: z.literal(retrievalTarget.ranker),
  embed: z.literal(retrievalTarget.embed),
  rerank: z.literal(retrievalTarget.rerank),
  dimensions: z.literal(retrievalTarget.dimensions),
  pricingVersion: z.literal(retrievalTarget.pricingVersion),
})

export function authorizedRetrieval(provider: ModelProvider | undefined) {
  return retrievalIdentity.safeParse(provider?.retrieval).success
}

const extractionIdentity = z.strictObject({
  destination: z.literal(extractionTarget.destination),
  model: z.literal(extractionTarget.model),
  pricingVersion: z.literal(extractionTarget.pricingVersion),
  purpose: z.literal(extractionTarget.purpose),
  policy: z.literal(extractionTarget.policy),
})

export function authorizedExtraction(provider: ModelProvider): boolean {
  return (
    typeof provider.generate === 'function' &&
    extractionIdentity.safeParse(provider.extraction).success
  )
}

/** 预留以一亿分之一元记账，可在多进程间原子实现。未知结果不释放预留。 */
export interface CallBudget {
  reserve: (
    purpose: Purpose,
    maximum: bigint,
  ) => {
    finish: (usage: TokenUsage, cost: bigint) => void
    fail: (status: number, insufficient: boolean) => void
  }
}

const reservation = z.object({ finish: z.function(), fail: z.function() })

const prices = {
  // 只按高峰、无优惠计上界。未命中输入、缓存命中输入、输出，单位为 10^-8 元/词元。
  generate: [200n, 4n, 800n],
  embed: [28n, 28n, 0n],
  rerank: [28n, 28n, 28n],
} as const

export function charge(purpose: Purpose, usage: TokenUsage) {
  const { input, cached, output } = usage
  if (
    ![input, cached, output].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    input < cached ||
    !input ||
    (purpose === 'embed' && output !== 0)
  ) {
    throw new Error('模型用量无效')
  }
  const [ordinary, hit, completion] = prices[purpose]
  return BigInt(input - cached) * ordinary + BigInt(cached) * hit + BigInt(output) * completion
}

export const money = (units: bigint) => BigDecimal.format(BigDecimal.make(units, 8))

const maxInput = 1_048_576
const maxOutput = 1024
// 按服务端上下文上限预留。不依赖本地分词刚好与供应商一致。精排每一对单独计入查询。
export function maximumCharge(purpose: Purpose, count: number) {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 32 ||
    (purpose === 'generate' && count !== 1)
  ) {
    throw new Error('模型批次无效')
  }
  return charge(
    purpose,
    purpose === 'generate'
      ? { input: maxInput, cached: 0, output: maxOutput }
      : { input: 32_768 * count, cached: 0, output: 0 },
  )
}

const tokens = z.int().nonnegative()
const extractionTokens = z.object({
  input: z.int().positive().max(maxInput),
  cached: tokens,
  output: tokens.max(maxOutput),
})
const extractionUsage = z.strictObject({
  ...extractionTokens.shape,
  model: z.literal(extractionTarget.model),
  purpose: z.literal(extractionTarget.purpose),
  elapsedMs: tokens,
  costCny: z.string(),
})

export function verifiedExtractionUsage(usage: unknown): boolean {
  const result = extractionUsage.safeParse(usage)
  if (!result.success || result.data.cached > result.data.input) {
    return false
  }
  const cost = charge('generate', result.data)
  return cost <= maximumCharge('generate', 1) && result.data.costCny === money(cost)
}

const retrievalUsage = z.strictObject({
  input: tokens.positive(),
  cached: tokens,
  output: tokens,
  model: z.string(),
  purpose: z.enum(['embed', 'rerank']),
  elapsedMs: tokens,
  costCny: z.string(),
})

export function verifiedRetrievalUsage(
  purpose: 'embed' | 'rerank',
  size: number,
  usage: unknown,
): usage is CallUsage {
  const result = retrievalUsage.safeParse(usage)
  if (!result.success || !Number.isSafeInteger(size) || size < 1 || size > 32) {
    return false
  }
  const value = result.data
  if (
    value.purpose !== purpose ||
    value.model !== modelNames[purpose] ||
    value.cached > value.input ||
    (purpose === 'embed' && value.output !== 0)
  ) {
    return false
  }
  const actual = charge(purpose, value)
  return actual <= maximumCharge(purpose, size) && value.costCny === money(actual)
}

// 只认已核对过的请求别名与对应版本，不按前缀或系列名推断价格。
const generatedBy = z.object({
  model: z.enum([extractionTarget.model, 'DeepSeek-V4.1-Flash-1214', 'deepseek-v4.1-flash-1214']),
})
const retrievedBy = z.object({ model: z.string().optional(), meta: z.unknown().optional() })
const billed = z.object({
  usage: z.object({
    total_tokens: tokens,
    prompt_tokens: tokens.optional(),
    completion_tokens: tokens.optional(),
    prompt_cache_hit_tokens: tokens.optional(),
    prompt_cache_miss_tokens: tokens.optional(),
  }),
})
const rerankTokens = z.object({
  input_tokens: tokens,
  output_tokens: tokens.optional(),
  image_tokens: z.literal(0).optional(),
})
const rerankBill = z.object({
  meta: z.object({ tokens: rerankTokens, billed_units: rerankTokens.partial().optional() }),
})
function meter(purpose: Purpose, data: unknown): TokenUsage {
  if (purpose === 'generate') {
    generatedBy.parse(data)
  } else {
    // 硅基流动可能省略模型名。仅从各自固定端点接收；有回显时必须与请求完全一致。
    const response = retrievedBy.parse(data)
    if (response.model !== undefined && response.model !== modelNames[purpose]) {
      throw new Error('模型身份不一致')
    }
    if (purpose === 'rerank' && response.meta !== undefined) {
      const { tokens, billed_units: units } = rerankBill.parse(data).meta
      return {
        input: Math.max(tokens.input_tokens, units?.input_tokens ?? 0),
        cached: 0,
        output: Math.max(tokens.output_tokens ?? 0, units?.output_tokens ?? 0),
      }
    }
  }
  const { usage } = billed.parse(data)
  const output = usage.completion_tokens ?? (purpose === 'generate' ? -1 : 0)
  const input = usage.prompt_tokens ?? (purpose === 'generate' ? -1 : usage.total_tokens - output)
  const cached = usage.prompt_cache_hit_tokens ?? 0
  if (
    input + output !== usage.total_tokens ||
    (usage.prompt_cache_miss_tokens !== undefined &&
      usage.prompt_cache_miss_tokens !== input - cached)
  ) {
    throw new Error('模型用量不一致')
  }
  const bill = { input, cached, output }
  return purpose === 'generate' ? extractionTokens.parse(bill) : bill
}
const chat = z.object({
  choices: z
    .array(
      z.object({
        index: z.literal(0).optional(),
        finish_reason: z.literal('stop'),
        message: z.object({ role: z.literal('assistant').optional(), content: z.string().min(1) }),
      }),
    )
    .length(1),
})
function decodeChat(data: unknown) {
  const content = chat.parse(data).choices[0]!.message.content
  // 这里只校验请求约定的 JSON 对象。逐字摘录及其证据对应关系由业务层核对。
  z.record(z.string(), z.unknown()).parse(JSON.parse(content))
  return content
}
const vectors = z.object({
  data: z.array(
    z.object({
      index: tokens,
      embedding: z.array(z.number()).length(1024),
    }),
  ),
})
const ranking = z.object({
  results: z.array(
    z.object({
      index: tokens,
      relevance_score: z.number(),
    }),
  ),
})

function ordered<T extends { index: number }>(values: T[], count: number) {
  values.sort((a, b) => a.index - b.index)
  if (values.length !== count || values.some((item, i) => item.index !== i)) {
    throw new Error('模型结果未逐项对应')
  }
  return values
}

function validateTexts(texts: readonly string[], maxBytes: number) {
  if (
    !Array.isArray(texts) ||
    texts.some(
      (text) =>
        typeof text !== 'string' ||
        !text.trim() ||
        !text.isWellFormed() ||
        Buffer.byteLength(text) > maxBytes,
    )
  ) {
    throw new ModelCallError('0')
  }
}

export function hostedModels(options: {
  keys: Partial<Record<Platform, string>>
  budget: CallBudget
  timeoutMs: number
  fetch?: typeof fetch
}): ModelProvider {
  const request = options.fetch ?? fetch
  const call = async <T>(
    purpose: Purpose,
    body: Record<string, unknown>,
    count: number,
    signal: AbortSignal,
    decode: (response: unknown) => T,
  ): Promise<ModelResult<T>> => {
    let ticket: ReturnType<CallBudget['reserve']> | undefined
    let maximum = 0n
    let settled: CallUsage | undefined
    let status = 0
    let insufficient = false
    try {
      const platform: Platform = purpose === 'generate' ? 'deepseek' : 'siliconflow'
      const key = options.keys[platform]
      if (!key) {
        throw new Error('未配置选定的模型提供方')
      }
      const target =
        purpose === 'generate' ? extractionTarget.destination : retrievalTarget[purpose]
      const model = modelNames[purpose]
      const start = performance.now()
      const payload = JSON.stringify({ model, ...body })
      maximum = maximumCharge(purpose, count)
      const stop = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)])
      stop.throwIfAborted()
      const reserved = options.budget.reserve(purpose, maximum)
      reservation.parse(reserved)
      ticket = reserved
      const response = await request(target, {
        method: 'POST',
        redirect: 'error',
        signal: stop,
        body: payload,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      })
      status = response.status
      if (response.redirected || (response.url && response.url !== target)) {
        throw new Error('模型响应端点不一致')
      }
      if (!response.ok) {
        insufficient = status === 402 || status === 403
        if (!insufficient) {
          insufficient = /余额|insufficient (balance|funds|credit)|quota exceeded/i.test(
            await response.text(),
          )
        }
        throw new Error('服务不可用')
      }
      const data: unknown = await response.json()
      const bill = meter(purpose, data)
      const cost = charge(purpose, bill)
      if (cost > maximum) {
        insufficient = true
        throw new Error('模型计量超出预留范围')
      }
      const usage = {
        ...bill,
        purpose,
        model,
        costCny: money(cost),
        elapsedMs: Math.round(performance.now() - start),
      }
      ticket.finish(bill, cost)
      settled = usage
      // 取消可能与响应同时到达。保留已知费用，但不向已取消的请求交付内容。
      stop.throwIfAborted()
      return { value: decode(data), usage }
    } catch {
      // 供应商的错误对象可能回显请求片段。只记录协议状态，拒绝重试计费不明的请求。
      if (!ticket || settled) {
        throw new ModelCallError('0', settled)
      }
      const failure = new ModelCallError(money(maximum))
      try {
        ticket.fail(status, insufficient || (status >= 200 && status < 300))
      } catch {
        failure.cause = new Error('无法写入失败回执，原预留仍未结算')
      }
      throw failure
    }
  }
  return {
    ...(options.keys.deepseek && {
      extraction: extractionTarget,
      generate: async (prompt: string, signal: AbortSignal) => {
        validateTexts([prompt], 131072)
        return call(
          'generate',
          {
            messages: [{ role: 'user', content: prompt }],
            max_tokens: maxOutput,
            temperature: 0,
            thinking: { type: 'disabled' },
            response_format: { type: 'json_object' },
          },
          1,
          signal,
          decodeChat,
        )
      },
    }),
    ...(options.keys.siliconflow && {
      retrieval: retrievalTarget,
      embed: async (input: readonly string[], signal: AbortSignal) => {
        validateTexts(input, 30_000)
        return call(
          'embed',
          { input, dimensions: 1024, encoding_format: 'float' },
          input.length,
          signal,
          (data) => ordered(vectors.parse(data).data, input.length).map((v) => v.embedding),
        )
      },
      rerank: async (query: string, documents: readonly string[], signal: AbortSignal) => {
        validateTexts([query], 4096)
        validateTexts(documents, 26_000)
        return call(
          'rerank',
          { query, documents, top_n: documents.length, return_documents: false },
          documents.length,
          signal,
          (data) =>
            ordered(ranking.parse(data).results, documents.length).map((r) => r.relevance_score),
        )
      },
    }),
  }
}
