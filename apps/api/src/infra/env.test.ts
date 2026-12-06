import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import { ENV_SCHEMA_KEYS, parseEnv } from './env.ts'

const ENV_EXAMPLE_PATH = resolveWorkspacePath('.env.example')

function parseDotEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) {
      continue
    }
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) {
      continue
    }
    const key = line.slice(0, eqIndex).trim()
    const value = line.slice(eqIndex + 1).trim()
    result[key] = value
  }
  return result
}

describe('infra/env（Zod v4 Fail-Fast 与 .env.example 一致性守卫）', () => {
  it.each(['APP_PUBLIC_URL', 'ADMIN_ORIGIN'])('%s 拒绝通配主机地址', async (key) => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    for (const url of [
      'https://*.example.test',
      'https://a?.example.test',
      'https://%2A.example.test',
    ]) {
      expect(() => parseEnv({ ...base, [key]: url })).toThrow(new RegExp(key))
    }
  })

  it('Webhook 密钥配置后不能全空白或与认证密钥相同', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    for (const secret of [' '.repeat(32), base.BETTER_AUTH_SECRET]) {
      expect(() => parseEnv({ ...base, WEBHOOK_HMAC_SECRET: secret })).toThrow(
        /WEBHOOK_HMAC_SECRET/,
      )
    }
    expect(parseEnv({ ...base, WEBHOOK_HMAC_SECRET: '' }).WEBHOOK_HMAC_SECRET).toBe('')
    const secret = 'distinct-webhook-secret-'.repeat(2)
    expect(parseEnv({ ...base, WEBHOOK_HMAC_SECRET: secret }).WEBHOOK_HMAC_SECRET).toBe(secret)
  })

  it('盲水印密钥配置后不能过短、全空白或与认证/Webhook 密钥复用', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const webhookSecret = 'distinct-webhook-secret-'.repeat(2)
    for (const secret of ['short-secret', ' '.repeat(32), base.BETTER_AUTH_SECRET]) {
      expect(() => parseEnv({ ...base, WATERMARK_BLIND_SECRET: secret })).toThrow(
        /WATERMARK_BLIND_SECRET/,
      )
    }
    expect(() =>
      parseEnv({
        ...base,
        WEBHOOK_HMAC_SECRET: webhookSecret,
        WATERMARK_BLIND_SECRET: webhookSecret,
      }),
    ).toThrow(/WATERMARK_BLIND_SECRET/)
    expect(parseEnv({ ...base, WATERMARK_BLIND_SECRET: '' }).WATERMARK_BLIND_SECRET).toBe('')
    const blindSecret = 'distinct-blind-watermark-secret-'.repeat(2)
    expect(parseEnv({ ...base, WATERMARK_BLIND_SECRET: blindSecret }).WATERMARK_BLIND_SECRET).toBe(
      blindSecret,
    )
  })

  it('生产环境拒绝人机验证和 Hatchet 的 Stub 配置', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const prod = { ...base, NODE_ENV: 'production' }
    expect(() => parseEnv(prod)).toThrow(/CAPTCHA_PROVIDER[\s\S]*HATCHET_PROVIDER/)
    const configured = {
      ...prod,
      CAPTCHA_PROVIDER: 'cap',
      HATCHET_PROVIDER: 'real',
      HATCHET_CLIENT_TOKEN: 'test-engine-token',
    }
    expect(() => parseEnv(configured)).toThrow(/BETTER_AUTH_SECRET/)
    const secrets = { ...configured, BETTER_AUTH_SECRET: 'test-auth-'.repeat(5) }
    expect(() =>
      parseEnv({ ...secrets, WEBHOOK_HMAC_SECRET: 'dev-only-webhook-hmac-secret-32-chars-min' }),
    ).toThrow(/WEBHOOK_HMAC_SECRET/)
    expect(parseEnv(secrets).NODE_ENV).toBe('production')
  })

  it('EnvSchema 声明键与根目录 .env.example 严格一一对应，且 .env.example 本身可通过校验', async () => {
    const content = await readFile(ENV_EXAMPLE_PATH, 'utf8')
    const parsedFile = parseDotEnvFile(content)
    const exampleKeys = Object.keys(parsedFile).toSorted()
    const schemaKeys = [...ENV_SCHEMA_KEYS].toSorted()

    expect(exampleKeys).toEqual(schemaKeys)

    const env = parseEnv(parsedFile)
    expect(env.APP_PORT).toBe(3000)
    expect(env.APP_TRUST_PROXY).toBe('loopback')
    expect(env.S3_FORCE_PATH_STYLE).toBe(true)
    expect(env.NODE_ENV).toBe('development')
  })

  it('安全基线 Fail-Fast：禁止 APP_TRUST_PROXY=true 及弱 BETTER_AUTH_SECRET', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))

    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: 'true' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: 'yes' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '*' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: 'all' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '0.0.0.0/0' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '::/0' })).toThrow(/APP_TRUST_PROXY/)
    // `node:net` isIP 精确校验：非法 IPv6、IPv4 掩码越界、IPv6 掩码越界均拒绝
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '::::::' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '10.0.0.1/33' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '2001:db8::1/129' })).toThrow(
      /APP_TRUST_PROXY/,
    )
    expect(parseEnv({ ...base, APP_TRUST_PROXY: '10.0.0.0/8' }).APP_TRUST_PROXY).toBe('10.0.0.0/8')
    expect(parseEnv({ ...base, APP_TRUST_PROXY: '2001:db8::/32' }).APP_TRUST_PROXY).toBe(
      '2001:db8::/32',
    )
    // 纯数字跳数已彻底禁用（Fastify 5 对数字 trustProxy 做 fail-closed），必须拒绝配置
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '0' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '1' })).toThrow(/APP_TRUST_PROXY/)
    expect(() => parseEnv({ ...base, APP_TRUST_PROXY: '2' })).toThrow(/APP_TRUST_PROXY/)
    // 显式关闭或合法关键字正常解析为 `false` / 关键字字符串
    expect(parseEnv({ ...base, APP_TRUST_PROXY: 'false' }).APP_TRUST_PROXY).toBe(false)
    expect(parseEnv({ ...base, APP_TRUST_PROXY: 'loopback' }).APP_TRUST_PROXY).toBe('loopback')

    expect(() => parseEnv({ ...base, HATCHET_PROVIDER: 'real', HATCHET_CLIENT_TOKEN: '' })).toThrow(
      /HATCHET_CLIENT_TOKEN/,
    )
    expect(
      parseEnv({ ...base, HATCHET_DASHBOARD_URL: 'http://localhost:8080' }).HATCHET_DASHBOARD_URL,
    ).toBe('http://localhost:8080')
    expect(() => parseEnv({ ...base, HATCHET_DASHBOARD_URL: 'not-a-url' })).toThrow(
      /HATCHET_DASHBOARD_URL/,
    )
    expect(() => parseEnv({ ...base, CAPTCHA_PROVIDER: 'aliyun' })).toThrow(/CAPTCHA_PROVIDER/)

    expect(() => parseEnv({ ...base, BETTER_AUTH_SECRET: 'too-short' })).toThrow(
      /BETTER_AUTH_SECRET/,
    )
    expect(() => parseEnv({ ...base, DATABASE_URL: '' })).toThrow(/DATABASE_URL/)
  })
})

describe('AI 服务端模型注册表', () => {
  it('规范化端点及字段规则，凭证轮换不影响策略标识', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const model = {
      AI_PROVIDER: 'openai-compatible',
      AI_MODEL: 'custom',
      AI_MODEL_CONTEXT_TOKENS: '8192',
      AI_MODEL_MAX_OUTPUT_TOKENS: '1024',
    }
    const first = parseEnv({
      ...base,
      ...model,
      AI_BASE_URL: 'https://EXAMPLE.test:443/v1/',
      AI_API_KEY: 'secret-one',
      AI_REDACT_FIELDS: 'email,name,email',
    })
    const second = parseEnv({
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
      const parse = () => parseEnv({ ...base, AI_MODELS_JSON: JSON.stringify(models) })
      expect(parse).toThrow(/AI_MODELS_JSON/)
      expect(parse).toThrow(/^(?![\s\S]*secret-sentinel)[\s\S]*$/)
    }
    expect(() =>
      parseEnv({ ...base, AI_MODELS_JSON: JSON.stringify([item]), AI_DEFAULT_MODEL: 'unknown' }),
    ).toThrow(/AI_DEFAULT_MODEL/)
    expect(parseEnv(base).aiModels.map(({ id }) => id)).toEqual([
      'stub-model',
      'stub-fast',
      'stub-reasoning',
    ])
  })
})
