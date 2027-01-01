import { createHash } from 'node:crypto'

import { Context, Redacted } from 'effect'
import { z } from 'zod'

import { allowsStub, parseEnvSchema, RuntimeModeSchema } from '../env.ts'
import { configuredSource, secretValue } from '../runtime-config.ts'

const AiProviderSchema = z.enum(['stub', 'openai-compatible', 'openai', 'anthropic'])
const AiIdSchema = z.string().trim().min(1).max(128)
const AiReasoningTagSchema = z
  .string()
  .regex(/^(?:[a-zA-Z][\w-]*)?$/)
  .default('')
const AiModelSchema = z.object({
  id: AiIdSchema,
  label: z.string().trim().min(1).max(128),
  provider: AiProviderSchema,
  providerName: z.string().trim().min(1).max(128),
  baseUrl: z.string().trim().optional(),
  apiKey: z.string().trim().optional(),
  model: AiIdSchema,
  supportsReasoning: z.boolean().optional(),
  supportsTools: z.boolean().default(true),
  reasoningTag: AiReasoningTagSchema,
  egressPolicyId: AiIdSchema.optional(),
  contextWindowTokens: z.int().positive(),
  maxOutputTokens: z.int().positive(),
})

const stubCapacity = { contextWindowTokens: 32_768, maxOutputTokens: 1024 }

export function isDeepSeekReasoningModel(model: string, baseUrl: string | undefined): boolean {
  return (
    baseUrl !== undefined &&
    URL.parse(baseUrl)?.hostname === 'api.deepseek.com' &&
    (model === 'deepseek-flash' || model === 'deepseek-v4-pro')
  )
}

function defaultAiCapacity(
  provider: z.output<typeof AiProviderSchema>,
  model: string,
  baseUrl: string,
) {
  if (provider === 'stub') {
    return stubCapacity
  }
  // 官方端点的已知模型按保守窗口及默认输出量配置，自托管同名模型仍须声明实际容量。
  if (isDeepSeekReasoningModel(model, baseUrl)) {
    return { contextWindowTokens: 128_000, maxOutputTokens: 8_192 }
  }
  return undefined
}

function normalizeAiEndpoint(value: string | undefined) {
  if (!value || /[*?#]/.test(value)) {
    return undefined
  }
  const url = URL.parse(value)
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    /[*?]/.test(url.hostname) ||
    url.hostname === '0.0.0.0' ||
    url.hostname === '[::]'
  ) {
    return undefined
  }
  return url.href.replace(/\/+$/, '')
}

function resolveAiModel(model: z.output<typeof AiModelSchema>, redactFields: string) {
  const { apiKey, baseUrl: rawBaseUrl, ...config } = model
  const baseUrl = model.provider === 'stub' ? undefined : normalizeAiEndpoint(rawBaseUrl)
  if (
    (model.provider !== 'stub' && (!baseUrl || !apiKey)) ||
    model.maxOutputTokens >= model.contextWindowTokens
  ) {
    return null
  }
  const egressPolicyId =
    model.egressPolicyId ??
    createHash('sha256')
      .update(JSON.stringify([model.id, model.provider, baseUrl, redactFields]))
      .digest('hex')
  return Object.freeze({
    ...config,
    baseUrl,
    apiKey: apiKey && model.provider !== 'stub' ? Redacted.make(apiKey) : undefined,
    egressPolicyId,
    supportsReasoning: model.supportsReasoning ?? Boolean(model.reasoningTag),
  })
}

export type AiModelConfig = NonNullable<ReturnType<typeof resolveAiModel>>

export const AiEnvSchema = z
  .object({
    NODE_ENV: RuntimeModeSchema,
    AI_PROVIDER: AiProviderSchema.default('stub'),
    AI_BASE_URL: z.string().trim().default(''),
    AI_API_KEY: z.string().trim().default(''),
    AI_MODEL: AiIdSchema.default('stub-model'),
    AI_MODELS_JSON: z.string().trim().default(''),
    AI_DEFAULT_MODEL: z.union([AiIdSchema, z.literal('')]).default(''),
    AI_PREDICTION_MODEL: z.union([AiIdSchema, z.literal('')]).optional(),
    AI_REASONING_TAG: AiReasoningTagSchema,
    AI_MAX_STEPS: z.coerce.number().pipe(z.int().min(1).max(10)).default(5),
    AI_CONTEXT_MAX_MESSAGES: z.coerce.number().pipe(z.int().min(4).max(100)).default(30),
    AI_CONTEXT_MAX_TOKENS: z.coerce.number().pipe(z.int().min(2000).max(128_000)).default(24_000),
    AI_STREAM_TIMEOUT_MS: z.coerce
      .number()
      .pipe(z.int().min(1).max(2_147_483_647))
      .default(120_000),
    AI_DAILY_TOKEN_BUDGET: z.coerce.number().pipe(z.int().nonnegative()).default(500_000),
    AI_REDACT_FIELDS: z.string().default(''),
    AI_MODEL_CONTEXT_TOKENS: z.coerce.number().pipe(z.int().nonnegative()).default(0),
    AI_MODEL_MAX_OUTPUT_TOKENS: z.coerce.number().pipe(z.int().nonnegative()).default(0),
  })
  .transform((env, ctx) => {
    const {
      AI_API_KEY: apiKey,
      AI_MODELS_JSON: modelsJson,
      AI_BASE_URL: baseUrl,
      ...publicEnv
    } = env
    const fields = [
      ...new Set(
        env.AI_REDACT_FIELDS.split(',')
          .map((key) => key.trim())
          .filter(Boolean),
      ),
    ].sort()
    const redactFields = fields.join(',')
    const fallbackCapacity = defaultAiCapacity(env.AI_PROVIDER, env.AI_MODEL, baseUrl)
    const capacity = {
      contextWindowTokens: env.AI_MODEL_CONTEXT_TOKENS || fallbackCapacity?.contextWindowTokens,
      maxOutputTokens: env.AI_MODEL_MAX_OUTPUT_TOKENS || fallbackCapacity?.maxOutputTokens,
    }
    const singleModel = {
      id: env.AI_MODEL,
      label: env.AI_MODEL,
      provider: env.AI_PROVIDER,
      providerName: env.AI_PROVIDER,
      baseUrl,
      apiKey,
      model: env.AI_MODEL,
      reasoningTag: env.AI_REASONING_TAG,
      supportsReasoning:
        (env.AI_PROVIDER !== 'stub' && fallbackCapacity !== undefined) ||
        Boolean(env.AI_REASONING_TAG),
      ...capacity,
    }
    const builtInStubs =
      env.AI_PROVIDER === 'stub' && env.AI_MODEL === 'stub-model'
        ? [
            {
              ...singleModel,
              id: 'stub-fast',
              label: '快速模拟',
              model: 'stub-fast',
              reasoningTag: '',
            },
            {
              ...singleModel,
              id: 'stub-reasoning',
              label: '推理模拟',
              model: 'stub-reasoning',
              supportsReasoning: true,
            },
          ]
        : []
    let input: unknown = [singleModel, ...builtInStubs]
    if (modelsJson) {
      try {
        input = JSON.parse(modelsJson)
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['AI_MODELS_JSON'],
          message: '模型清单必须是合法 JSON',
        })
        return z.NEVER
      }
    }
    const parsed = z.array(AiModelSchema).min(1).safeParse(input)
    if (!parsed.success) {
      ctx.addIssue({
        code: 'custom',
        path: [modelsJson ? 'AI_MODELS_JSON' : 'AI_MODEL'],
        message: '模型注册项或容量无效',
      })
      return z.NEVER
    }
    const models: AiModelConfig[] = []
    const ids = new Set<string>()
    for (const [index, config] of parsed.data.entries()) {
      if (config.provider === 'stub' && !allowsStub(env)) {
        ctx.addIssue({
          code: 'custom',
          path: modelsJson ? ['AI_MODELS_JSON', index, 'provider'] : ['AI_PROVIDER'],
          message: '仅开发和测试环境可以使用 Stub 模型',
        })
        return z.NEVER
      }
      if (
        !allowsStub(env) &&
        (config.apiKey === 'replace-with-provider-key' ||
          config.apiKey === 'CHANGE_ME' ||
          config.apiKey?.startsWith('dev-only-'))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: modelsJson ? ['AI_MODELS_JSON', index, 'apiKey'] : ['AI_API_KEY'],
          message: '生产环境禁止使用示例模型密钥',
        })
        return z.NEVER
      }
      const model = resolveAiModel(config, redactFields)
      if (!model || ids.has(config.id)) {
        ctx.addIssue({
          code: 'custom',
          path: [modelsJson ? 'AI_MODELS_JSON' : 'AI_MODEL'],
          message: '模型 ID 重复、端点或凭证无效，或最大输出量超出窗口容量',
        })
        return z.NEVER
      }
      ids.add(model.id)
      models.push(model)
    }
    const defaultId = env.AI_DEFAULT_MODEL || models[0]?.id
    if (!defaultId || !ids.has(defaultId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_DEFAULT_MODEL'],
        message: '默认模型必须存在于注册表',
      })
      return z.NEVER
    }
    // 未指定时优先使用官方 Flash，否则使用默认模型。显式留空可关闭。
    const predictionId =
      env.AI_PREDICTION_MODEL ??
      models.find(
        (model) =>
          model.model === 'deepseek-flash' && isDeepSeekReasoningModel(model.model, model.baseUrl),
      )?.id ??
      defaultId
    if (predictionId && !ids.has(predictionId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_PREDICTION_MODEL'],
        message: '输入预测模型必须存在于注册表',
      })
      return z.NEVER
    }
    return {
      ...publicEnv,
      AI_PREDICTION_MODEL: predictionId || undefined,
      AI_DEFAULT_MODEL: defaultId,
      AI_REDACT_FIELDS: redactFields,
      aiModels: Object.freeze(models),
      aiRedactFields: Object.freeze(fields),
    }
  })

export type AiEnv = z.output<typeof AiEnvSchema>

export function parseAiEnv(source: Record<string, string | undefined>): AiEnv {
  const config = configuredSource(source)
  const apiKey = secretValue(source, 'AI_API_KEY')
  const input = { ...config, AI_API_KEY: apiKey }
  // 旧环境清单继续兼容。文件清单只允许引用模型专用密钥，不能读取其他服务凭证。
  if (config.AI_MODELS_JSON && source.AI_MODELS_JSON === undefined) {
    const models = z
      .array(z.record(z.string(), z.unknown()))
      .parse(JSON.parse(config.AI_MODELS_JSON))
    const resolved = models.map(({ apiKeyEnv, ...model }) => {
      if (apiKeyEnv === undefined) {
        return model
      }
      if (typeof apiKeyEnv !== 'string' || !/^AI_(?:[A-Z0-9_]+_)?API_KEY$/.test(apiKeyEnv)) {
        throw new Error('ai.models.apiKeyEnv 必须引用已设置的 AI_API_KEY 或 AI_*_API_KEY')
      }
      const value = apiKeyEnv === 'AI_API_KEY' ? apiKey : secretValue(source, apiKeyEnv)
      if (!value?.trim()) {
        throw new Error('ai.models.apiKeyEnv 引用的密钥未设置')
      }
      return { ...model, apiKey: value }
    })
    return parseEnvSchema(AiEnvSchema, { ...input, AI_MODELS_JSON: JSON.stringify(resolved) })
  }
  return parseEnvSchema(AiEnvSchema, input)
}

export class AiEnvService extends Context.Service<AiEnvService, AiEnv>()(
  '@verluma/api/AiEnvService',
) {}
