import { isIP } from 'node:net'
import process from 'node:process'

import { Context, Effect, Layer } from 'effect'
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

  // 可观测性
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url(),
  OTEL_SERVICE_NAME: z.string().trim().min(1).default('verluma-api'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
})

type RuntimeModeEnv = Pick<z.infer<typeof EnvObjectSchema>, 'NODE_ENV'>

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
