import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnvFile } from 'node:util'

import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import { parseAiEnv } from './ai-env.ts'
import { EnvSchema, parseEnv } from './env.ts'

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

describe('infra/env（启动环境变量校验）', () => {
  it('运行模式必须显式配置，只有开发和测试可以使用 Stub', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    for (const mode of [undefined, '', 'staging']) {
      expect(() => parseEnv({ ...base, NODE_ENV: mode })).toThrow(/NODE_ENV/)
    }
    for (const mode of ['development', 'test']) {
      const env = parseEnv({ ...base, NODE_ENV: mode })
      expect(env.CAPTCHA_PROVIDER).toBe('stub')
      expect(env.HATCHET_PROVIDER).toBe('stub')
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
    expect(parseAiEnv(prod).aiModels.map((model) => model.provider)).toEqual(['openai-compatible'])
  })

  it('基础配置忽略未安装模块的所有 AI 配置', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const env = parseEnv({
      ...base,
      ...productionOverrides,
      AI_MODELS_JSON: '{',
      AI_MAX_STEPS: 'invalid',
    })
    expect(Object.keys(env).filter((key) => /^(AI_|ai)/.test(key))).toEqual([])
  })

  it('人机验证仅允许 stub 和 cap，生产环境分别拒绝人机验证与 Hatchet 的 Stub', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const aliyun = EnvSchema.safeParse({ ...base, CAPTCHA_PROVIDER: 'aliyun' })
    expect(aliyun.error?.issues).toEqual([
      expect.objectContaining({ code: 'invalid_value', path: ['CAPTCHA_PROVIDER'] }),
    ])
    for (const key of ['CAPTCHA_PROVIDER', 'HATCHET_PROVIDER']) {
      expect(() => parseEnv({ ...base, ...productionOverrides, [key]: 'stub' })).toThrow(
        new RegExp(key),
      )
    }
  })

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

  it('生产环境拒绝人机验证和 Hatchet 的 Stub 配置', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const prod = { ...base, NODE_ENV: 'production' }
    expect(() => parseEnv(prod)).toThrow(/CAPTCHA_PROVIDER[\s\S]*HATCHET_PROVIDER/)
    const configured = {
      ...prod,
      CAPTCHA_PROVIDER: 'cap',
      HATCHET_PROVIDER: 'real',
      HATCHET_CLIENT_TOKEN: 'test-engine-token',
      AI_MODELS_JSON: productionOverrides.AI_MODELS_JSON,
    }
    expect(() => parseEnv(configured)).toThrow(/BETTER_AUTH_SECRET/)
    const secrets = { ...configured, BETTER_AUTH_SECRET: 'test-auth-'.repeat(5) }
    expect(() =>
      parseEnv({ ...secrets, WEBHOOK_HMAC_SECRET: 'dev-only-webhook-hmac-secret-32-chars-min' }),
    ).toThrow(/WEBHOOK_HMAC_SECRET/)
    expect(parseEnv(secrets).NODE_ENV).toBe('production')
  })

  it('API 与 Worker 的生产配置无需迁移凭证，旧配置中的凭证也不会进入运行态', async () => {
    const { DATABASE_MIGRATE_URL, ...base } = parseDotEnvFile(
      await readFile(ENV_EXAMPLE_PATH, 'utf8'),
    )
    const production = { ...base, ...productionOverrides }
    for (const role of ['api', 'worker']) {
      expect(parseEnv({ ...production, APP_ROLE: role }).APP_ROLE).toBe(role)
      expect(parseEnv({ ...production, APP_ROLE: role, DATABASE_MIGRATE_URL })).not.toHaveProperty(
        'DATABASE_MIGRATE_URL',
      )
    }
  })

  it('.env.example 仅提供运行必填项与本地迁移连接，可使用默认值启动', async () => {
    const { DATABASE_MIGRATE_URL, ...runtime } = parseDotEnvFile(
      await readFile(ENV_EXAMPLE_PATH, 'utf8'),
    )
    expect(DATABASE_MIGRATE_URL).toBeTruthy()
    for (const key of Object.keys(runtime)) {
      const withoutKey = { ...runtime, [key]: undefined }
      expect(() => parseEnv(withoutKey), `${key} 可以从模板省略`).toThrow(new RegExp(key))
    }

    const env = parseEnv(runtime)
    expect(env.APP_PORT).toBe(3000)
    expect(env.APP_TRUST_PROXY).toBe('loopback')
    expect(env.S3_FORCE_PATH_STYLE).toBe(true)
    expect(env.NODE_ENV).toBe('development')
    expect(env.LOG_DRAIN_MODE).toBe('disabled')
    expect(env.LOG_ARCHIVE_ENABLED).toBe(false)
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
    expect(() => parseEnv({ ...base, BETTER_AUTH_SECRET: 'too-short' })).toThrow(
      /BETTER_AUTH_SECRET/,
    )
    expect(() => parseEnv({ ...base, DATABASE_URL: '' })).toThrow(/DATABASE_URL/)
  })

  it('APP_TRUST_PROXY 拒绝 /0 全网段，并将关键字与逗号段归一化为 Fastify 可接受的规范串', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))

    // `proxy-addr` 对 `/0` 全网段与大小写关键字都不宽容，必须在启动前拒绝或归一化
    for (const value of ['10.0.0.0/0', 'fe80::/0', '192.168.1.0/0']) {
      expect(() => parseEnv({ ...base, APP_TRUST_PROXY: value })).toThrow(/APP_TRUST_PROXY/)
    }

    const cases: readonly (readonly [string, string])[] = [
      ['LOOPBACK', 'loopback'],
      ['loopback,', 'loopback'],
      ['  LoopBack , 10.0.0.0/8 ,', 'loopback,10.0.0.0/8'],
      ['LINKLOCAL,UNIQUELOCAL', 'linklocal,uniquelocal'],
    ]
    const normalized = cases.map(([input, expected]) => {
      const { APP_TRUST_PROXY } = parseEnv({ ...base, APP_TRUST_PROXY: input })
      expect(APP_TRUST_PROXY).toBe(expected)
      return APP_TRUST_PROXY
    })

    // 归一化结果必须能直接交给 Fastify 建实例并通过 ready()，否则仍属启动期崩溃
    await Promise.all(
      normalized.map(async (trustProxy) => {
        const app = Fastify({ trustProxy, logger: false })
        await app.ready()
        await app.close()
      }),
    )
  })
})

describe('审计与登录日志外部外发（Log Drain）与冷归档', () => {
  async function loadBase() {
    return parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
  }

  it('默认全关闭：disabled / 空地址 / 空令牌 / ndjson / 5000ms / 不归档', async () => {
    const base = await loadBase()
    const env = parseEnv(base)
    expect(env.LOG_DRAIN_MODE).toBe('disabled')
    expect(env.LOG_DRAIN_HTTP_URL).toBe('')
    expect(env.LOG_DRAIN_HTTP_TOKEN).toBe('')
    expect(env.LOG_DRAIN_HTTP_FORMAT).toBe('ndjson')
    expect(env.LOG_DRAIN_TIMEOUT_MS).toBe(5_000)
    expect(env.LOG_ARCHIVE_ENABLED).toBe(false)
  })

  it('http 模式缺地址、非 http/https 协议、内嵌账密与通配符均 Fail-Fast', async () => {
    const base = await loadBase()
    // 缺 LOG_DRAIN_HTTP_URL
    expect(() => parseEnv({ ...base, LOG_DRAIN_MODE: 'http' })).toThrow(/LOG_DRAIN_HTTP_URL/)
    // 非 http/https 协议（包括 disabled 模式下误配的地址）
    for (const url of [
      'file:///var/log/audit.ndjson',
      'ftp://drain.example.test/logs',
      'tcp://drain.example.test:9000',
    ]) {
      expect(() => parseEnv({ ...base, LOG_DRAIN_MODE: 'http', LOG_DRAIN_HTTP_URL: url })).toThrow(
        /LOG_DRAIN_HTTP_URL/,
      )
      expect(() =>
        parseEnv({ ...base, LOG_DRAIN_MODE: 'disabled', LOG_DRAIN_HTTP_URL: url }),
      ).toThrow(/LOG_DRAIN_HTTP_URL/)
    }
    // 内嵌用户名或密码
    for (const url of [
      'https://user:pass@drain.example.test/logs',
      'https://user@drain.example.test/logs',
    ]) {
      expect(() => parseEnv({ ...base, LOG_DRAIN_MODE: 'http', LOG_DRAIN_HTTP_URL: url })).toThrow(
        /LOG_DRAIN_HTTP_URL/,
      )
    }
    // 通配主机地址
    for (const url of ['https://*.example.test/logs', 'https://a?.example.test/logs']) {
      expect(() => parseEnv({ ...base, LOG_DRAIN_MODE: 'http', LOG_DRAIN_HTTP_URL: url })).toThrow(
        /LOG_DRAIN_HTTP_URL/,
      )
    }
  })

  it('http 模式接受合法地址、令牌、json 格式与超时边界值', async () => {
    const base = await loadBase()
    for (const url of ['https://drain.example.test/ingest', 'http://localhost:8080/ingest']) {
      const env = parseEnv({
        ...base,
        LOG_DRAIN_MODE: 'http',
        LOG_DRAIN_HTTP_URL: url,
        LOG_DRAIN_HTTP_TOKEN: 'drain-token-0123456789',
        LOG_DRAIN_HTTP_FORMAT: 'json',
      })
      expect(env.LOG_DRAIN_MODE).toBe('http')
      expect(env.LOG_DRAIN_HTTP_URL).toBe(url)
      expect(env.LOG_DRAIN_HTTP_TOKEN).toBe('drain-token-0123456789')
      expect(env.LOG_DRAIN_HTTP_FORMAT).toBe('json')
    }
    for (const timeout of ['500', '30000']) {
      expect(parseEnv({ ...base, LOG_DRAIN_TIMEOUT_MS: timeout }).LOG_DRAIN_TIMEOUT_MS).toBe(
        Number(timeout),
      )
    }
    for (const timeout of ['499', '30001', '500.5', 'abc']) {
      expect(() => parseEnv({ ...base, LOG_DRAIN_TIMEOUT_MS: timeout })).toThrow(
        /LOG_DRAIN_TIMEOUT_MS/,
      )
    }
    expect(() => parseEnv({ ...base, LOG_DRAIN_HTTP_FORMAT: 'xml' })).toThrow(
      /LOG_DRAIN_HTTP_FORMAT/,
    )
    expect(() => parseEnv({ ...base, LOG_DRAIN_MODE: 'kafka' })).toThrow(/LOG_DRAIN_MODE/)
  })

  it('stdout 模式与开启冷归档均正常通过', async () => {
    const base = await loadBase()
    const stdoutEnv = parseEnv({ ...base, LOG_DRAIN_MODE: 'stdout' })
    expect(stdoutEnv.LOG_DRAIN_MODE).toBe('stdout')
    expect(stdoutEnv.LOG_ARCHIVE_ENABLED).toBe(false)

    const archiveEnv = parseEnv({
      ...base,
      LOG_DRAIN_MODE: 'http',
      LOG_DRAIN_HTTP_URL: 'https://drain.example.test/ingest',
      LOG_ARCHIVE_ENABLED: 'true',
    })
    expect(archiveEnv.LOG_ARCHIVE_ENABLED).toBe(true)
    expect(() => parseEnv({ ...base, LOG_ARCHIVE_ENABLED: 'yes' })).toThrow(/LOG_ARCHIVE_ENABLED/)
  })

  it('全空白令牌 Fail-Fast，生产环境拒绝 dev-only 前缀令牌', async () => {
    const base = await loadBase()
    expect(() =>
      parseEnv({
        ...base,
        LOG_DRAIN_MODE: 'http',
        LOG_DRAIN_HTTP_URL: 'https://drain.example.test/ingest',
        LOG_DRAIN_HTTP_TOKEN: ' '.repeat(16),
      }),
    ).toThrow(/LOG_DRAIN_HTTP_TOKEN/)

    const prod = { ...base, ...productionOverrides }
    expect(parseEnv(prod).LOG_DRAIN_HTTP_TOKEN).toBe('')
    expect(() => parseEnv({ ...prod, LOG_DRAIN_HTTP_TOKEN: 'dev-only-drain-token' })).toThrow(
      /LOG_DRAIN_HTTP_TOKEN/,
    )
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
