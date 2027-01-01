import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv as parseDotEnvFile } from 'node:util'

import { describe, expect, it, onTestFinished } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import { AiEnvSchema, parseAiEnv } from './env.ts'

const ENV_EXAMPLE_PATH = resolveWorkspacePath('.env.example')

const liveAi = {
  id: 'live',
  label: '正式模型',
  model: 'live',
  provider: 'openai-compatible',
  providerName: '测试供应商',
  baseUrl: 'https://models.example.test/v1',
  apiKey: 'test-model-key',
  contextWindowTokens: 8192,
  maxOutputTokens: 1024,
}
const productionOverrides = {
  NODE_ENV: 'production',
  BETTER_AUTH_SECRET: 'test-auth-'.repeat(5),
  CAPTCHA_PROVIDER: 'cap',
  HATCHET_PROVIDER: 'real',
  HATCHET_CLIENT_TOKEN: 'test-engine-token',
  AI_MODELS_JSON: JSON.stringify([liveAi]),
}

describe('AI 模型环境边界', () => {
  it('工具轮次和截止时间必须为正，日额度允许为零', () => {
    const env = { NODE_ENV: 'test', AI_PROVIDER: 'stub' }
    expect(AiEnvSchema.parse(env)).toMatchObject({
      AI_MAX_STEPS: 5,
      AI_STREAM_TIMEOUT_MS: 120_000,
      AI_DAILY_TOKEN_BUDGET: 500_000,
    })
    expect(AiEnvSchema.parse({ ...env, AI_DAILY_TOKEN_BUDGET: '0' }).AI_DAILY_TOKEN_BUDGET).toBe(0)
    for (const override of [
      { AI_MAX_STEPS: '0' },
      { AI_MAX_STEPS: '11' },
      { AI_STREAM_TIMEOUT_MS: '0' },
      { AI_DAILY_TOKEN_BUDGET: '-1' },
    ]) {
      expect(AiEnvSchema.safeParse({ ...env, ...override }).success).toBe(false)
    }
  })

  it('运行模式必须显式配置，只有开发和测试可以使用 Stub', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    for (const mode of ['development', 'test']) {
      expect(
        parseAiEnv({ ...base, NODE_ENV: mode }).aiModels.every(
          (model) => model.provider === 'stub',
        ),
      ).toBe(true)
    }
  })

  it('生产环境拒绝模型清单中任一 Stub，也拒绝单模型回退到 Stub', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const prod = { ...base, ...productionOverrides }
    const stub = { ...liveAi, id: 'mock', label: '模拟', model: 'mock', provider: 'stub' }
    expect(() => parseAiEnv({ ...prod, AI_MODELS_JSON: JSON.stringify([liveAi, stub]) })).toThrow(
      /AI_MODELS_JSON\.1\.provider/,
    )
    expect(() => parseAiEnv({ ...prod, AI_MODELS_JSON: '' })).toThrow(/AI_PROVIDER/)
    for (const apiKey of ['replace-with-provider-key', 'CHANGE_ME', 'dev-only-key']) {
      expect(() =>
        parseAiEnv({ ...prod, AI_MODELS_JSON: JSON.stringify([{ ...liveAi, apiKey }]) }),
      ).toThrow(/示例模型密钥/)
    }
    expect(parseAiEnv(prod).aiModels.map((model) => model.provider)).toEqual(['openai-compatible'])
  })
})
describe('AI 服务端模型注册表', () => {
  it('预测优先使用官方 Flash，缺省使用默认模型，可单独指定或留空关闭', () => {
    const flash = {
      ...liveAi,
      id: 'quick',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
    }
    const prod = { ...productionOverrides, AI_MODELS_JSON: JSON.stringify([liveAi, flash]) }
    expect(parseAiEnv(productionOverrides).AI_PREDICTION_MODEL).toBe('live')
    expect(parseAiEnv(prod).AI_PREDICTION_MODEL).toBe('quick')
    expect(parseAiEnv({ ...prod, AI_PREDICTION_MODEL: '' }).AI_PREDICTION_MODEL).toBeUndefined()
    expect(parseAiEnv({ ...prod, AI_PREDICTION_MODEL: 'live' }).AI_PREDICTION_MODEL).toBe('live')
    expect(() => parseAiEnv({ ...prod, AI_PREDICTION_MODEL: 'unknown' })).toThrow(
      /AI_PREDICTION_MODEL/,
    )
  })

  it('规范化端点及字段规则，凭证轮换不影响策略标识', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const model = {
      AI_PROVIDER: 'openai-compatible',
      AI_MODEL: 'custom',
      AI_MODEL_CONTEXT_TOKENS: '8192',
      AI_MODEL_MAX_OUTPUT_TOKENS: '1024',
    }
    const first = parseAiEnv({
      ...base,
      ...model,
      AI_BASE_URL: 'https://EXAMPLE.test:443/v1/',
      AI_API_KEY: 'secret-one',
      AI_REDACT_FIELDS: 'email,name,email',
    })
    const second = parseAiEnv({
      ...base,
      ...model,
      AI_BASE_URL: 'https://example.test/v1',
      AI_API_KEY: 'secret-two',
      AI_REDACT_FIELDS: 'name, email',
    })
    expect(first.aiRedactFields).toEqual(['email', 'name'])
    expect(first.aiModels[0]?.egressPolicyId).toBe(second.aiModels[0]?.egressPolicyId)
    expect(first.aiModels[0]?.baseUrl).toBe('https://example.test/v1')
    expect(JSON.stringify({ first, second })).not.toMatch(/secret-one|secret-two/)
    expect(Object.isFrozen(first.aiModels)).toBe(true)
    expect(Object.isFrozen(first.aiModels[0])).toBe(true)
  })

  it('拒绝重复 ID、未知默认模型、非法地址、缺失密钥与无效容量', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const item = {
      id: 'demo',
      model: 'demo',
      label: '测试模型',
      provider: 'openai-compatible',
      providerName: '测试供应商',
      baseUrl: 'http://localhost:8080/v1',
      apiKey: 'secret-sentinel',
      contextWindowTokens: 8192,
      maxOutputTokens: 1024,
    }
    for (const models of [
      [item, item],
      [{ ...item, baseUrl: 'http://%2A.example.test' }],
      [{ ...item, apiKey: '' }],
      [{ ...item, maxOutputTokens: 8192 }],
    ]) {
      const parse = () => parseAiEnv({ ...base, AI_MODELS_JSON: JSON.stringify(models) })
      expect(parse).toThrow(/AI_MODELS_JSON/)
      expect(parse).toThrow(/^(?![\s\S]*secret-sentinel)[\s\S]*$/)
    }
    expect(() =>
      parseAiEnv({ ...base, AI_MODELS_JSON: JSON.stringify([item]), AI_DEFAULT_MODEL: 'unknown' }),
    ).toThrow(/AI_DEFAULT_MODEL/)
    expect(parseAiEnv(base).aiModels.map(({ id }) => id)).toEqual([
      'stub-model',
      'stub-fast',
      'stub-reasoning',
    ])
  })
})

it('模型文件支持单模型、独立密钥引用与显式关闭预测，生产仍逐个检查模型', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-models-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const secret = join(dir, 'key')
  await writeFile(secret, 'secret-multiple\n')
  const read = async (ai: unknown) => {
    const file = join(await mkdtemp(join(dir, 'case-')), 'config.json')
    await writeFile(file, JSON.stringify({ ai }))
    return () =>
      parseAiEnv({
        NODE_ENV: 'production',
        VERLUMA_CONFIG_FILE: file,
        AI_BASE_URL: liveAi.baseUrl,
        AI_API_KEY: 'secret-single',
        AI_LIVE_API_KEY_FILE: secret,
      })
  }
  const single = await read({
    model: 'live',
    provider: liveAi.provider,
    reasoningTag: 'think',
    modelContextTokens: 8192,
    modelMaxOutputTokens: 1024,
    predictionModel: '',
    maxSteps: 2,
    contextMaxMessages: 12,
    contextMaxTokens: 4096,
    streamTimeoutMs: 30000,
    dailyTokenBudget: 10000,
    redactFields: ['email'],
  })
  expect(single()).toMatchObject({
    AI_PREDICTION_MODEL: undefined,
    AI_MAX_STEPS: 2,
    AI_CONTEXT_MAX_MESSAGES: 12,
    AI_CONTEXT_MAX_TOKENS: 4096,
    AI_STREAM_TIMEOUT_MS: 30000,
    AI_DAILY_TOKEN_BUDGET: 10000,
    aiRedactFields: ['email'],
    aiModels: [expect.objectContaining({ id: 'live', reasoningTag: 'think' })],
  })
  const model = { ...liveAi, apiKey: undefined, apiKeyEnv: 'AI_LIVE_API_KEY' }
  const multiple = await read({ models: [model], defaultModel: 'live' })
  expect(multiple().AI_DEFAULT_MODEL).toBe('live')
  expect(JSON.stringify(multiple())).not.toContain('secret-multiple')
  expect(await read({ models: [liveAi] })).toThrow(/禁止明文/)
  expect(await read({ models: [{ ...model, apiKeyEnv: 'BETTER_AUTH_SECRET' }] })).toThrow(
    /apiKeyEnv/,
  )
  expect(await read({ models: [{ ...model, apiKeyEnv: 'AI_MISSING_API_KEY' }] })).toThrow(
    /apiKeyEnv/,
  )
  expect(await read({ models: [model, { ...model, id: 'fake', provider: 'stub' }] })).toThrow(
    /AI_MODELS_JSON.1.provider/,
  )
})
