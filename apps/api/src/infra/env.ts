import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import process from 'node:process'

import { Context, Effect, Layer, Redacted } from 'effect'
import { z } from 'zod'

const BooleanStringSchema = z.enum(['true', 'false']).transform((value) => value === 'true')
const ConcreteUrlSchema = z.url().pipe(
  z.string().refine((value) => !/[*?]/.test(value) && !/[*?]/.test(new URL(value).hostname), {
    message: '必须配置具体地址，禁止使用通配符 * 或 ?',
  }),
)

const TRUST_PROXY_ALLOWED_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal'])
const CIDR_MASK_PATTERN = /^\d{1,3}$/

/** 用 `node:net` 的 `isIP` 精确校验单个 IP 或 CIDR（IPv4 掩码 0~32、IPv6 掩码 0~128） */
function isValidIpOrCidr(token: string): boolean {
  const slashIndex = token.indexOf('/')
  const ipPart = slashIndex === -1 ? token : token.slice(0, slashIndex)
  const family = isIP(ipPart)
  if (family === 0) {
    return false
  }
  if (slashIndex === -1) {
    return true
  }
  const maskPart = token.slice(slashIndex + 1)
  if (!CIDR_MASK_PATTERN.test(maskPart)) {
    return false
  }
  const mask = Number(maskPart)
  return family === 4 ? mask <= 32 : mask <= 128
}

function isValidTrustProxyToken(token: string): boolean {
  const lowered = token.toLowerCase()
  if (lowered === '0.0.0.0/0' || lowered === '::/0') {
    return false
  }
  if (TRUST_PROXY_ALLOWED_KEYWORDS.has(lowered)) {
    return true
  }
  return isValidIpOrCidr(token)
}

/**
 * 代理信任配置校验（ADR 0002 安全红线）：
 * Fastify 5 已对数字型 `trustProxy` 做 fail-closed 处理以防 `X-Forwarded-*` 伪造，
 * 因此这里彻底禁用纯数字跳数，仅允许 `false`（显式关闭）或可信反代 CIDR / IP / loopback，
 * 严禁配置 `true`、`yes`、`*`、`all` 或全网段。
 */
function parseTrustProxyTokens(val: string): string[] {
  return val
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

const TrustProxySchema = z
  .string()
  .trim()
  .min(1)
  .refine((val) => !/^(?:true|yes|\*|all|\d+)$/i.test(val), {
    message:
      'APP_TRUST_PROXY 严禁设为 true、yes、all、通配符或纯数字跳数，请改用 false、loopback 或反代 IP/CIDR',
  })
  .refine(
    (val) => {
      if (val.toLowerCase() === 'false') {
        return true
      }
      const tokens = parseTrustProxyTokens(val)
      return tokens.length > 0 && tokens.every(isValidTrustProxyToken)
    },
    {
      message:
        'APP_TRUST_PROXY 必须为 false、合法 IP/CIDR（禁止 0.0.0.0/0 与 ::/0）或 loopback/linklocal/uniquelocal',
    },
  )
  .transform((val): string | false => (val.toLowerCase() === 'false' ? false : val))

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

const EnvObjectSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  APP_PORT: z.coerce.number().pipe(z.int().min(1).max(65_535)).default(3000),
  APP_HOST: z.string().trim().min(1).default('0.0.0.0'),
  APP_TRUST_PROXY: TrustProxySchema.default('loopback'),
  APP_PUBLIC_URL: ConcreteUrlSchema,
  ADMIN_ORIGIN: ConcreteUrlSchema,

  // PostgreSQL 18 双账号隔离（运行态无 DDL/无 BYPASSRLS，迁移态使用 Owner）
  DATABASE_URL: z.string().trim().min(1),
  DATABASE_MIGRATE_URL: z.string().trim().min(1),

  // Redis
  REDIS_URL: z.string().trim().min(1),

  // Better Auth
  BETTER_AUTH_SECRET: z.string().min(32, 'BETTER_AUTH_SECRET 长度不得少于 32 位'),
  BETTER_AUTH_URL: z.url(),
  AUTH_DBSC_ENABLED: BooleanStringSchema.default(false),

  // 通用 Webhook HMAC 示例（渠道无关；密钥留空则不注册任何回调渠道，严禁与 BETTER_AUTH_SECRET 复用）
  WEBHOOK_PROVIDER_NAME: z.string().trim().min(1).default('generic'),
  WEBHOOK_HMAC_SECRET: z.string().default(''),
  // 服务端盲水印主密钥（留空则仅下发明水印追踪码，不下发暗水印图块；严禁与 BETTER_AUTH_SECRET / WEBHOOK_HMAC_SECRET 复用）
  WATERMARK_BLIND_SECRET: z.string().default(''),

  // S3 兼容对象存储
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().trim().min(1).default('us-east-1'),
  S3_BUCKET: z.string().trim().min(1),
  S3_ACCESS_KEY_ID: z.string().trim().min(1),
  S3_SECRET_ACCESS_KEY: z.string().trim().min(1),
  S3_FORCE_PATH_STYLE: BooleanStringSchema.default(true),

  // 外部适配层（均支持 stub 与生产实现切换）
  CAPTCHA_PROVIDER: z.enum(['stub', 'cap', 'aliyun']).default('stub'),
  HATCHET_PROVIDER: z.enum(['stub', 'real']).default('stub'),
  HATCHET_CLIENT_TOKEN: z.string().default(''),
  HATCHET_DASHBOARD_URL: z.union([z.literal(''), z.url()]).default(''),

  // AI 助手
  AI_PROVIDER: AiProviderSchema.default('stub'),
  AI_BASE_URL: z.string().trim().default(''),
  AI_API_KEY: z.string().trim().default(''),
  AI_MODEL: AiIdSchema.default('stub-model'),
  AI_MODELS_JSON: z.string().trim().default(''),
  AI_DEFAULT_MODEL: z.union([AiIdSchema, z.literal('')]).default(''),
  AI_REASONING_TAG: AiReasoningTagSchema,
  AI_MAX_STEPS: z.coerce.number().pipe(z.int().min(1).max(10)).default(5),
  AI_CONTEXT_MAX_MESSAGES: z.coerce.number().pipe(z.int().min(4).max(100)).default(30),
  AI_CONTEXT_MAX_TOKENS: z.coerce.number().pipe(z.int().min(2000).max(128_000)).default(24_000),
  AI_STREAM_TIMEOUT_MS: z.coerce.number().pipe(z.int().min(1).max(2_147_483_647)).default(120_000),
  AI_DAILY_TOKEN_BUDGET: z.coerce.number().pipe(z.int().nonnegative()).default(500_000),
  AI_REDACT_FIELDS: z.string().default(''),
  AI_MODEL_CONTEXT_TOKENS: z.coerce.number().pipe(z.int().nonnegative()).default(0),
  AI_MODEL_MAX_OUTPUT_TOKENS: z.coerce.number().pipe(z.int().nonnegative()).default(0),

  // 可观测性
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url(),
  OTEL_SERVICE_NAME: z.string().trim().min(1).default('verluma-api'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // 审计与登录日志外部流式外发（Log Drain）与冷归档，默认全关闭
  LOG_DRAIN_MODE: z.enum(['disabled', 'stdout', 'http']).default('disabled'),
  LOG_DRAIN_HTTP_URL: z.union([z.literal(''), ConcreteUrlSchema]).default(''),
  LOG_DRAIN_HTTP_TOKEN: z.string().default(''),
  LOG_DRAIN_HTTP_FORMAT: z.enum(['json', 'ndjson']).default('ndjson'),
  LOG_DRAIN_TIMEOUT_MS: z.coerce.number().pipe(z.int().min(500).max(30_000)).default(5_000),
  LOG_ARCHIVE_ENABLED: BooleanStringSchema.default(false),
})

type RuntimeModeEnv = Pick<z.infer<typeof EnvObjectSchema>, 'NODE_ENV'>

/** Log Drain 外发端点：仅允许 http/https 且禁止内嵌凭据，防止误配 `file://` 等非法协议与凭证泄露 */
function isDrainHttpUrl(value: string): boolean {
  const url = URL.parse(value)
  return (
    url !== null &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username.length === 0 &&
    url.password.length === 0
  )
}

export function isProduction(env: RuntimeModeEnv): boolean {
  return env.NODE_ENV === 'production'
}

export function isTest(env: RuntimeModeEnv): boolean {
  return env.NODE_ENV === 'test'
}

/**
 * 应用环境变量 Fail-Fast 校验 Schema（与根目录 `.env.example` 严格一一对应，由单测守卫）。
 */
export const EnvSchema = EnvObjectSchema.superRefine((env, ctx) => {
  const adminUrl = URL.parse(env.ADMIN_ORIGIN)
  if (
    env.AUTH_DBSC_ENABLED &&
    (adminUrl?.protocol !== 'https:' || URL.parse(env.BETTER_AUTH_URL)?.origin !== adminUrl.origin)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_DBSC_ENABLED'],
      message: '设备绑定要求管理台使用 HTTPS，并通过同源 /api 反向代理 Better Auth',
    })
  }
  if (isProduction(env)) {
    for (const key of [
      'BETTER_AUTH_SECRET',
      'WEBHOOK_HMAC_SECRET',
      'WATERMARK_BLIND_SECRET',
      'LOG_DRAIN_HTTP_TOKEN',
    ] as const) {
      if (env[key].trimStart().startsWith('dev-only-')) {
        ctx.addIssue({ code: 'custom', path: [key], message: '生产环境须使用独立生成的密钥' })
      }
    }
    if (env.CAPTCHA_PROVIDER === 'stub') {
      ctx.addIssue({
        code: 'custom',
        path: ['CAPTCHA_PROVIDER'],
        message: '生产环境必须使用 CAPTCHA_PROVIDER=cap',
      })
    }
    if (env.HATCHET_PROVIDER === 'stub') {
      ctx.addIssue({
        code: 'custom',
        path: ['HATCHET_PROVIDER'],
        message: '生产环境必须使用 HATCHET_PROVIDER=real',
      })
    }
  }
  if (env.HATCHET_PROVIDER === 'real' && env.HATCHET_CLIENT_TOKEN.trim().length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['HATCHET_CLIENT_TOKEN'],
      message: 'HATCHET_PROVIDER=real 时必须配置 HATCHET_CLIENT_TOKEN',
    })
  }
  if (env.CAPTCHA_PROVIDER === 'aliyun') {
    ctx.addIssue({
      code: 'custom',
      path: ['CAPTCHA_PROVIDER'],
      message: 'CAPTCHA_PROVIDER=aliyun 尚未接入生产适配器，请改用 cap 或 stub，严禁静默降级',
    })
  }
  if (env.LOG_DRAIN_MODE === 'http' && env.LOG_DRAIN_HTTP_URL.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['LOG_DRAIN_HTTP_URL'],
      message: 'LOG_DRAIN_MODE=http 时必须配置 LOG_DRAIN_HTTP_URL',
    })
  } else if (env.LOG_DRAIN_HTTP_URL.length > 0 && !isDrainHttpUrl(env.LOG_DRAIN_HTTP_URL)) {
    ctx.addIssue({
      code: 'custom',
      path: ['LOG_DRAIN_HTTP_URL'],
      message: 'LOG_DRAIN_HTTP_URL 必须是 http/https 协议的具体地址，禁止内嵌用户名或密码等凭据',
    })
  }
  if (env.LOG_DRAIN_HTTP_TOKEN.length > 0 && env.LOG_DRAIN_HTTP_TOKEN.trim().length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['LOG_DRAIN_HTTP_TOKEN'],
      message: 'LOG_DRAIN_HTTP_TOKEN 配置后不得为全空白字符',
    })
  }
  if (
    env.WEBHOOK_HMAC_SECRET.length > 0 &&
    (env.WEBHOOK_HMAC_SECRET.length < 32 ||
      env.WEBHOOK_HMAC_SECRET.trim().length === 0 ||
      env.WEBHOOK_HMAC_SECRET === env.BETTER_AUTH_SECRET)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['WEBHOOK_HMAC_SECRET'],
      message: 'WEBHOOK_HMAC_SECRET 配置后长度不得少于 32 位，禁止全空白或复用 BETTER_AUTH_SECRET',
    })
  }
  if (
    env.WATERMARK_BLIND_SECRET.length > 0 &&
    (env.WATERMARK_BLIND_SECRET.length < 32 ||
      env.WATERMARK_BLIND_SECRET.trim().length === 0 ||
      env.WATERMARK_BLIND_SECRET === env.BETTER_AUTH_SECRET ||
      env.WATERMARK_BLIND_SECRET === env.WEBHOOK_HMAC_SECRET)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['WATERMARK_BLIND_SECRET'],
      message:
        'WATERMARK_BLIND_SECRET 配置后长度不得少于 32 位，禁止全空白或复用 BETTER_AUTH_SECRET / WEBHOOK_HMAC_SECRET',
    })
  }
}).transform((env, ctx) => {
  const { AI_API_KEY: apiKey, AI_MODELS_JSON: modelsJson, AI_BASE_URL: baseUrl, ...publicEnv } = env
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
      ctx.addIssue({ code: 'custom', path: ['AI_MODELS_JSON'], message: '模型清单必须是合法 JSON' })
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
  for (const config of parsed.data) {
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
  return {
    ...publicEnv,
    AI_DEFAULT_MODEL: defaultId,
    AI_REDACT_FIELDS: redactFields,
    aiModels: Object.freeze(models),
    aiRedactFields: Object.freeze(fields),
  }
})

export type AppEnv = z.infer<typeof EnvSchema>

export const ENV_SCHEMA_KEYS = Object.keys(
  EnvObjectSchema.shape,
) as readonly (keyof typeof EnvObjectSchema.shape)[]

/**
 * 启动期 Fail-Fast 环境变量解析：缺项或非法配置直接抛出清晰的简体中文诊断信息。
 */
export function parseEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const result = EnvSchema.safeParse(source)
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('\n')
    throw new Error(`环境变量校验失败（Fail-Fast）：\n${details}`)
  }
  return result.data
}

/**
 * 应用环境配置 Effect Service。
 */
export class EnvService extends Context.Service<EnvService, AppEnv>()('@verluma/api/EnvService') {
  static layer(source: Record<string, string | undefined> = process.env) {
    return Layer.effect(
      EnvService,
      Effect.try({
        try: () => EnvService.of(parseEnv(source)),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    )
  }
}
