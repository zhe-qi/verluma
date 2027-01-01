import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { z } from 'zod'

import { resolveWorkspacePath } from '#shared/workspace-path'

const list = z.array(
  z
    .string()
    .trim()
    .min(1)
    .regex(/^[^,]+$/),
)
const object = z.record(z.string(), z.unknown())
const integer = z.int().nonnegative()

// 只允许清单中的策略字段。具体业务约束继续由各模块原有的校验器负责。
const schema = z
  .strictObject({
    auth: z
      .strictObject({
        twoFactorPolicy: z.string(),
        twoFactorRoles: list,
        sessionIdleSeconds: integer,
        sessionMaxSeconds: integer,
      })
      .partial(),
    enterprise: z
      .strictObject({
        grantTtlSeconds: integer,
        syncBatchSize: integer,
        expansionThreshold: integer,
      })
      .partial(),
    logging: z.strictObject({ drainTimeoutMs: integer.optional() }),
    context: z
      .strictObject({ parser: object, extractor: object, siliconflow: object, retrieval: object })
      .partial(),
    external: z.strictObject({ clients: z.array(object).optional() }),
    transfers: z.strictObject({ budget: object.optional() }),
    ai: z
      .strictObject({
        provider: z.string(),
        model: z.string(),
        models: z.array(object).min(1),
        defaultModel: z.string(),
        predictionModel: z.string(),
        reasoningTag: z.string(),
        maxSteps: integer,
        contextMaxMessages: integer,
        contextMaxTokens: integer,
        streamTimeoutMs: integer,
        dailyTokenBudget: integer,
        redactFields: list,
        modelContextTokens: integer,
        modelMaxOutputTokens: integer,
      })
      .partial(),
  })
  .partial()

type Source = Record<string, string | undefined>

function compile(input: unknown) {
  const result = schema.safeParse(input)
  if (!result.success) {
    const paths = result.error.issues.map((issue) => issue.path.join('.') || '根节点')
    throw new Error(`VERLUMA_CONFIG_FILE 配置项未知或类型错误：${paths.join('、')}`)
  }
  const { auth, enterprise, logging, context, ai, external, transfers } = result.data
  if (ai?.models?.some((model) => 'apiKey' in model)) {
    throw new Error('VERLUMA_CONFIG_FILE 的 ai.models 禁止明文 apiKey，请使用 apiKeyEnv')
  }
  const fields = {
    AUTH_2FA_POLICY: auth?.twoFactorPolicy,
    AUTH_2FA_ROLES: auth?.twoFactorRoles?.join(','),
    AUTH_SESSION_IDLE_SECONDS: auth?.sessionIdleSeconds,
    AUTH_SESSION_MAX_SECONDS: auth?.sessionMaxSeconds,
    ENTERPRISE_GRANT_TTL_SECONDS: enterprise?.grantTtlSeconds,
    ENTERPRISE_SYNC_BATCH_SIZE: enterprise?.syncBatchSize,
    ENTERPRISE_EXPANSION_THRESHOLD: enterprise?.expansionThreshold,
    LOG_DRAIN_TIMEOUT_MS: logging?.drainTimeoutMs,
    CONTEXT_PARSER: context?.parser,
    CONTEXT_EXTRACTOR: context?.extractor,
    CONTEXT_SILICONFLOW: context?.siliconflow,
    CONTEXT_RETRIEVAL: context?.retrieval,
    EXTERNAL_CLIENTS: external?.clients,
    VERLUMA_TRANSFER_BUDGET: transfers?.budget,
    AI_PROVIDER: ai?.provider,
    AI_MODEL: ai?.model,
    AI_MODELS_JSON: ai?.models,
    AI_DEFAULT_MODEL: ai?.defaultModel,
    AI_PREDICTION_MODEL: ai?.predictionModel,
    AI_REASONING_TAG: ai?.reasoningTag,
    AI_MAX_STEPS: ai?.maxSteps,
    AI_CONTEXT_MAX_MESSAGES: ai?.contextMaxMessages,
    AI_CONTEXT_MAX_TOKENS: ai?.contextMaxTokens,
    AI_STREAM_TIMEOUT_MS: ai?.streamTimeoutMs,
    AI_DAILY_TOKEN_BUDGET: ai?.dailyTokenBudget,
    AI_REDACT_FIELDS: ai?.redactFields?.join(','),
    AI_MODEL_CONTEXT_TOKENS: ai?.modelContextTokens,
    AI_MODEL_MAX_OUTPUT_TOKENS: ai?.modelMaxOutputTokens,
  }
  const values: Source = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      values[key] = typeof value === 'object' ? JSON.stringify(value) : String(value)
    }
  }
  return Object.freeze(values)
}

// 每个进程固定使用启动快照，避免请求期间读盘或各模块读到不同版本。
const snapshots = new Map<string, Readonly<Source>>()

function readStartupFile(path: string) {
  // oxlint-disable-next-line verluma/no-sync-io -- parseEnv 在启动阶段同步加载配置和挂载凭证，不在请求中重读。
  return readFileSync(path, 'utf8')
}

function readConfig(file: string) {
  const cached = snapshots.get(file)
  if (cached) {
    return cached
  }
  let input: unknown
  try {
    const path = isAbsolute(file) ? file : resolveWorkspacePath(file)
    input = JSON.parse(readStartupFile(path))
  } catch {
    throw new Error('VERLUMA_CONFIG_FILE 无法读取或不是有效的 JSON 文件')
  }
  const values = compile(input)
  snapshots.set(file, values)
  return values
}

// 文件任务和外部接入也会在请求中读取单项，避免复制整个进程环境。
export function configuredValue(source: Source, key: string) {
  const file = source['VERLUMA_CONFIG_FILE']
  const value = file === undefined ? undefined : readConfig(file)[key]
  if (value !== undefined && source[key] !== undefined) {
    throw new Error(`VERLUMA_CONFIG_FILE 与环境变量 ${key} 重复配置，请仅保留一处`)
  }
  return value ?? source[key]
}

export function configuredSource(source: Source): Source {
  const file = source['VERLUMA_CONFIG_FILE']
  if (file === undefined) {
    return source
  }
  const config = readConfig(file)
  for (const key of Object.keys(config)) {
    configuredValue(source, key)
  }
  return { ...source, ...config }
}

// 只读取调用方明确允许的凭证，不展开任意 *_FILE，也不写回进程环境。
export function secretValue(source: Source, key: string) {
  const name = key + '_FILE'
  const path = source[name]
  if (path === undefined) {
    return source[key]
  }
  if (source[key]) {
    throw new Error(name + ' 与 ' + key + ' 重复配置，请仅保留一处')
  }
  if (!isAbsolute(path)) {
    throw new Error(name + ' 必须使用绝对路径')
  }
  let value: string
  try {
    value = readStartupFile(path).replace(/\r?\n$/, '')
  } catch {
    throw new Error(name + ' 无法读取')
  }
  if (!value.trim() || /[\r\n\0]/.test(value)) {
    throw new Error(name + ' 必须是非空单行凭证')
  }
  return value
}
