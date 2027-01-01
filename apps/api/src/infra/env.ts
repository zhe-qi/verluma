import { isIP } from 'node:net'
import process from 'node:process'

import { Context, Effect, Layer } from 'effect'
import { z } from 'zod'

import { toError } from '#shared/to-error'
import { CodeKeySchema } from '@verluma/contract'
import { loadPasswordBlocklist } from '@verluma/db/password-policy'

import { configuredSource, secretValue } from './runtime-config.ts'
import { webhookVerificationError } from './webhook-adapters.ts'

const BooleanStringSchema = z.enum(['true', 'false']).transform((value) => value === 'true')
const ConcreteUrlSchema = z.url().pipe(
  z.string().refine((value) => !/[*?]/.test(value) && !/[*?]/.test(new URL(value).hostname), {
    message: '必须配置具体地址，禁止使用通配符 * 或 ?',
  }),
)

const TRUST_PROXY_ALLOWED_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal'])
const CIDR_MASK_PATTERN = /^\d{1,3}$/

/** 用 `node:net` 的 `isIP` 精确校验单个 IP 或 CIDR（IPv4 掩码 1~32、IPv6 掩码 1~128，`/0` 全网段一律拒绝） */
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
  // `proxy-addr` 拒绝 `/0` 全网段（等于信任任意来源），必须在启动前拦住。
  return family === 4 ? mask >= 1 && mask <= 32 : mask >= 1 && mask <= 128
}

function normalizeTrustProxyToken(token: string): string {
  const lowered = token.toLowerCase()
  return TRUST_PROXY_ALLOWED_KEYWORDS.has(lowered) ? lowered : token
}

function isValidTrustProxyToken(token: string): boolean {
  if (TRUST_PROXY_ALLOWED_KEYWORDS.has(token.toLowerCase())) {
    return true
  }
  // `/0` 全网段已由 `isValidIpOrCidr` 的掩码下界拦住，无需再单独枚举。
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
  .transform((val): string | false =>
    // 输出归一化后的规范串：关键字转小写、去空白与空逗号段，直接交给 `proxy-addr` 也不会崩。
    val.toLowerCase() === 'false'
      ? false
      : parseTrustProxyTokens(val).map(normalizeTrustProxyToken).join(','),
  )

export const RuntimeModeSchema = z.enum(['development', 'test', 'production'], {
  error: '必须显式配置为 development、test 或 production',
})

const developmentIdleSeconds = 7 * 86400
const developmentMaxSeconds = 30 * 86400

const EnvObjectSchema = z.object({
  NODE_ENV: RuntimeModeSchema,
  APP_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  APP_PORT: z.coerce.number().pipe(z.int().min(1).max(65_535)).default(3000),
  APP_HOST: z.string().trim().min(1).default('0.0.0.0'),
  APP_TRUST_PROXY: TrustProxySchema.default('loopback'),
  APP_TRUST_TRACEPARENT: BooleanStringSchema.optional(),
  APP_PUBLIC_URL: ConcreteUrlSchema,
  ADMIN_ORIGIN: ConcreteUrlSchema,

  // 运行态仅使用无 DDL 权限、无 BYPASSRLS 的数据库账号。
  DATABASE_URL: z.string().trim().min(1),
  // module:context-engine
  CONTEXT_DATABASE_URL: z.string().trim().min(1).optional(),
  CONTEXT_EXTRACTOR: z.string().trim().min(1).optional(),
  CONTEXT_EXTRACTOR_KEY: z.string().trim().min(1).optional(),
  CONTEXT_DOCLING_URL: z.string().trim().optional(),
  CONTEXT_DOCLING_KEY: z.string().trim().optional(),
  CONTEXT_DOCLING_VERSION: z.string().trim().optional(),
  CONTEXT_DOCLING_FORMATS: z.string().trim().optional(),
  CONTEXT_DOCLING_TIMEOUT_MS: z.string().trim().optional(),
  CONTEXT_DOCLING_CONCURRENCY: z.string().trim().optional(),
  CONTEXT_HINDSIGHT_MODE: z.enum(['disabled', 'remote']).optional(),
  CONTEXT_HINDSIGHT_MODEL_POLICIES: z.string().trim().optional(),
  CONTEXT_HINDSIGHT_URL: z.string().trim().optional(),
  CONTEXT_HINDSIGHT_KEY: z.string().trim().optional(),
  CONTEXT_HINDSIGHT_APPROVED: BooleanStringSchema.optional(),
  CONTEXT_PARSER: z.string().trim().min(1).optional(),
  CONTEXT_SILICONFLOW: z.string().trim().min(1).optional(),
  CONTEXT_SILICONFLOW_KEY: z.string().trim().min(1).optional(),
  CONTEXT_RETRIEVAL: z.string().trim().min(1).optional(),
  CONTEXT_SEGMENTER_WASM: z.string().trim().min(1).optional(),
  CONTEXT_DATABASE_ROLES: z.string().trim().min(1).optional(),
  // endmodule

  STATE_PROVIDER: z.enum(['redis', 'postgres']).default('redis'),
  REDIS_URL: z.string().trim().default(''),

  // Better Auth
  BETTER_AUTH_SECRET: z.string().min(32, 'BETTER_AUTH_SECRET 长度不得少于 32 位'),
  BETTER_AUTH_URL: z.url(),
  // 未配置时允许仅使用本地认证。企业同步必须同时配置两项。
  ENTERPRISE_SYNC_CONFIG_FILE: z.string().trim().min(1).optional(),
  ENTERPRISE_GRANT_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .max(86400 * 30)
    .optional(),
  ENTERPRISE_SYNC_BATCH_SIZE: z.coerce.number().int().positive().max(500).default(100),
  ENTERPRISE_EXPANSION_THRESHOLD: z.coerce.number().int().positive().optional(),
  AUTH_2FA_POLICY: z.enum(['disabled', 'optional', 'super-admin', 'all']).default('disabled'),
  AUTH_PASSWORD_BLOCKLIST_FILE: z.string().trim().min(1).optional(),
  AUTH_2FA_ROLES: z
    .string()
    .default('')
    .transform((value) => (value === '' ? [] : value.split(',')))
    .pipe(z.array(CodeKeySchema)),
  AUTH_DBSC_ENABLED: BooleanStringSchema.default(false),
  AUTH_SESSION_IDLE_SECONDS: z.coerce
    .number()
    .int()
    .min(120)
    .max(developmentIdleSeconds)
    .optional(),
  AUTH_SESSION_MAX_SECONDS: z.coerce.number().int().min(300).max(developmentMaxSeconds).optional(),

  // 每个端点只信任一种 Standard Webhooks 签名算法。
  WEBHOOK_PROVIDER_NAME: z.string().trim().min(1).max(64).default('standard'),
  WEBHOOK_VERIFICATION_KEY: z.string().default(''),
  WEBHOOK_PREVIOUS_VERIFICATION_KEY: z.string().optional(),
  WEBHOOK_ENDPOINT_ID: z.string().optional(),

  // S3 兼容对象存储
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().trim().min(1).default('us-east-1'),
  S3_BUCKET: z.string().trim().min(1),
  S3_ACCESS_KEY_ID: z.string().trim().min(1),
  S3_SECRET_ACCESS_KEY: z.string().trim().min(1),
  S3_FORCE_PATH_STYLE: BooleanStringSchema.default(true),

  // 外部适配层（均支持 stub 与生产实现切换）
  CAPTCHA_PROVIDER: z.enum(['stub', 'cap'], { error: '仅支持 stub 或 cap' }).optional(),
  HATCHET_WORKER_SLOTS: z.coerce.number().int().positive().default(16),
  HATCHET_PROVIDER: z.enum(['stub', 'real', 'embedded']).default('stub'),
  HATCHET_CLIENT_TOKEN: z.string().default(''),

  // 可观测性
  DEV_OTLP_ENABLED: BooleanStringSchema.optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().trim().default(''),
  OTEL_SERVICE_NAME: z.string().trim().min(1).default('verluma-api'),

  // 审计与登录日志外部流式外发（Log Drain）与冷归档，默认全关闭
  LOG_DRAIN_MODE: z.enum(['disabled', 'stdout', 'http']).default('disabled'),
  LOG_DRAIN_HTTP_URL: z.union([z.literal(''), ConcreteUrlSchema]).default(''),
  LOG_DRAIN_HTTP_TOKEN: z.string().default(''),
  LOG_DRAIN_HTTP_FORMAT: z.enum(['json', 'ndjson']).default('ndjson'),
  LOG_DRAIN_TIMEOUT_MS: z.coerce.number().pipe(z.int().min(500).max(30_000)).default(5_000),
  LOG_ARCHIVE_ENABLED: BooleanStringSchema.default(false),
})

type RuntimeModeEnv = Pick<z.infer<typeof EnvObjectSchema>, 'NODE_ENV'>

export function allowsStub(env: RuntimeModeEnv): boolean {
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test'
}

/** 遥测与日志外发端点：仅允许 http/https 且禁止内嵌凭据，防止误配 `file://` 等非法协议与凭证泄露 */
function isCredentialFreeHttpUrl(value: string): boolean {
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

const ResolvedEnvSchema = EnvObjectSchema.transform((env) => {
  const development = env.NODE_ENV === 'development'
  return {
    ...env,
    CAPTCHA_PROVIDER:
      env.CAPTCHA_PROVIDER ??
      (env.NODE_ENV === 'production' ? ('cap' as const) : ('stub' as const)),
    AUTH_SESSION_IDLE_SECONDS:
      env.AUTH_SESSION_IDLE_SECONDS ?? (development ? developmentIdleSeconds : 900),
    AUTH_SESSION_MAX_SECONDS:
      env.AUTH_SESSION_MAX_SECONDS ?? (development ? developmentMaxSeconds : 28800),
  }
})

/**
 * API 与 Worker 启动时的环境变量校验；根目录 `.env.example` 提供最小本地配置。
 */
export const EnvSchema = ResolvedEnvSchema.superRefine((env, ctx) => {
  if (env.AUTH_2FA_POLICY === 'disabled' && env.AUTH_2FA_ROLES.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_2FA_ROLES'],
      message: '指定强制绑定角色前，须将 AUTH_2FA_POLICY 设为 optional、super-admin 或 all',
    })
  }
  if (env.NODE_ENV !== 'development') {
    if (env.AUTH_SESSION_IDLE_SECONDS > 3600) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_SESSION_IDLE_SECONDS'],
        message: '闲置期限不能超过 3600 秒',
      })
    }
    if (env.AUTH_SESSION_MAX_SECONDS > 86400) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_SESSION_MAX_SECONDS'],
        message: '会话最长存活时间不能超过 86400 秒',
      })
    }
  }
  if (env.AUTH_SESSION_IDLE_SECONDS > env.AUTH_SESSION_MAX_SECONDS) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_SESSION_IDLE_SECONDS'],
      message: '闲置期限不能超过会话最长存活时间',
    })
  }
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (
    endpoint
      ? !isCredentialFreeHttpUrl(endpoint)
      : isProduction(env) || (env.NODE_ENV === 'development' && env.DEV_OTLP_ENABLED)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['OTEL_EXPORTER_OTLP_ENDPOINT'],
      message: '遥测外发需要不含凭证的 HTTP 或 HTTPS 地址',
    })
  }
  if (env.STATE_PROVIDER === 'redis' && !env.REDIS_URL) {
    ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: 'Redis 状态后端需要 REDIS_URL' })
  }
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
    const database = URL.parse(env.DATABASE_URL)
    if (
      database?.password === 'verluma_app_dev' ||
      (database?.username === 'postgres' && database.password === 'postgres')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: '生产环境禁止使用本地示例数据库凭证',
      })
    }
    for (const key of [
      'BETTER_AUTH_SECRET',
      'LOG_DRAIN_HTTP_TOKEN',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'HATCHET_CLIENT_TOKEN',
    ] as const) {
      const value = env[key].trim()
      if (
        value.startsWith('dev-only-') ||
        value === 'CHANGE_ME' ||
        (key === 'S3_ACCESS_KEY_ID' && value === 'verluma-dev')
      ) {
        ctx.addIssue({ code: 'custom', path: [key], message: '生产环境须使用独立生成的密钥' })
      }
    }
  }
  if (!allowsStub(env)) {
    if (env.CAPTCHA_PROVIDER === 'stub') {
      ctx.addIssue({
        code: 'custom',
        path: ['CAPTCHA_PROVIDER'],
        message: '生产环境必须使用 CAPTCHA_PROVIDER=cap',
      })
    }
    if (env.HATCHET_PROVIDER !== 'real') {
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
  if (env.LOG_DRAIN_MODE === 'http' && env.LOG_DRAIN_HTTP_URL.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['LOG_DRAIN_HTTP_URL'],
      message: 'LOG_DRAIN_MODE=http 时必须配置 LOG_DRAIN_HTTP_URL',
    })
  } else if (
    env.LOG_DRAIN_HTTP_URL.length > 0 &&
    !isCredentialFreeHttpUrl(env.LOG_DRAIN_HTTP_URL)
  ) {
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
  const key = env.WEBHOOK_VERIFICATION_KEY
  const previous = env.WEBHOOK_PREVIOUS_VERIFICATION_KEY || undefined
  const endpointId = env.WEBHOOK_ENDPOINT_ID || undefined
  if (key || previous || endpointId) {
    const issue =
      key === env.BETTER_AUTH_SECRET || previous === env.BETTER_AUTH_SECRET
        ? 'Webhook 验签密钥不得复用 BETTER_AUTH_SECRET'
        : webhookVerificationError(key, previous, endpointId)
    if (issue) {
      ctx.addIssue({ code: 'custom', path: ['WEBHOOK_VERIFICATION_KEY'], message: issue })
    }
  }
})

export type AppEnv = z.infer<typeof EnvSchema>

export const runtimeSecretKeys = [
  'DATABASE_URL',
  'REDIS_URL',
  'BETTER_AUTH_SECRET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'HATCHET_CLIENT_TOKEN',
  'LOG_DRAIN_HTTP_TOKEN',
  'WEBHOOK_VERIFICATION_KEY',
  'WEBHOOK_PREVIOUS_VERIFICATION_KEY',
  // module:context-engine
  'CONTEXT_DATABASE_URL',
  'CONTEXT_EXTRACTOR_KEY',
  'CONTEXT_DOCLING_KEY',
  'CONTEXT_HINDSIGHT_KEY',
  'CONTEXT_SILICONFLOW_KEY',
  // endmodule
] as const satisfies readonly (keyof AppEnv)[]

/**
 * 启动期 Fail-Fast 环境变量解析：缺项或非法配置直接抛出清晰的简体中文诊断信息。
 */
export function parseEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const config = { ...configuredSource(source) }
  for (const key of runtimeSecretKeys) {
    config[key] = secretValue(source, key)
  }
  return parseEnvSchema(EnvSchema, config)
}

export function parseEnvSchema<S extends z.ZodType>(
  schema: S,
  source: Record<string, string | undefined>,
): z.output<S> {
  const result = schema.safeParse(source)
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
export class EnvService extends Context.Service<
  EnvService,
  AppEnv & { readonly passwordBlocklist?: ReadonlySet<string> }
>()('@verluma/api/EnvService') {
  static fromEnv(env: AppEnv) {
    const file = env.AUTH_PASSWORD_BLOCKLIST_FILE
    if (!file) {
      return Layer.succeed(EnvService, env)
    }
    return Layer.effect(
      EnvService,
      Effect.tryPromise({
        try: async () => ({ ...env, passwordBlocklist: await loadPasswordBlocklist(file) }),
        catch: () =>
          new Error(
            'AUTH_PASSWORD_BLOCKLIST_FILE 无法读取或格式错误，请逐行提供 SHA-256 十六进制摘要',
          ),
      }),
    )
  }

  static layer(source: Record<string, string | undefined> = process.env) {
    return Layer.unwrap(
      Effect.try({
        try: () => EnvService.fromEnv(parseEnv(source)),
        catch: toError,
      }),
    )
  }
}
