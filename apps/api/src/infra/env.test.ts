import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv as parseDotEnvFile } from 'node:util'

import { Effect } from 'effect'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'

import { hashNewPassword } from '#shared/password'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { resolveWorkspacePath } from '#shared/workspace-path'

import { EnvSchema, EnvService, parseEnv } from './env.ts'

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
  DATABASE_URL: 'postgres://runtime:fixture@localhost/fixture',
  S3_ACCESS_KEY_ID: 'fixture-access',
  S3_SECRET_ACCESS_KEY: 'fixture-secret',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  BETTER_AUTH_SECRET: 'test-auth-'.repeat(5),
  CAPTCHA_PROVIDER: 'cap',
  HATCHET_PROVIDER: 'real',
  HATCHET_CLIENT_TOKEN: 'test-engine-token',
  AI_MODELS_JSON: JSON.stringify([liveAi]),
}

describe('infra/env（启动环境变量校验）', () => {
  it('仅生产及开启外发的开发环境需要 OTLP 端点', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const key = 'OTEL_EXPORTER_OTLP_ENDPOINT'
    for (const env of [base, { ...base, NODE_ENV: 'test', DEV_OTLP_ENABLED: 'true' }]) {
      expect(() => parseEnv({ ...env, [key]: undefined })).not.toThrow()
    }
    for (const env of [
      { ...base, DEV_OTLP_ENABLED: 'true' },
      { ...base, ...productionOverrides },
    ]) {
      for (const value of [undefined, '', 'file:///tmp', 'https://user:secret@collector']) {
        expect(() => parseEnv({ ...env, [key]: value })).toThrow(/OTEL_EXPORTER_OTLP_ENDPOINT/)
      }
    }
  })

  it('生产拦截本地示例凭证和部署占位值', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const prod = { ...base, ...productionOverrides }
    for (const key of [
      'DATABASE_URL',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'BETTER_AUTH_SECRET',
    ]) {
      expect(() => parseEnv({ ...prod, [key]: base[key] })).toThrow(new RegExp(key))
    }
    for (const key of ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'HATCHET_CLIENT_TOKEN']) {
      expect(() => parseEnv({ ...prod, [key]: 'CHANGE_ME' })).toThrow(new RegExp(key))
    }
  })

  it('文件凭证仅在解析时注入，冲突、空文件和读取失败只提示变量名', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const dir = await mkdtemp(join(tmpdir(), 'verluma-secret-'))
    try {
      const path = join(dir, 'sensitive-path')
      const key = 'BETTER_AUTH_SECRET'
      const input = {
        ...base,
        ...productionOverrides,
        [key]: undefined,
        BETTER_AUTH_SECRET_FILE: path,
      }
      expect(() => parseEnv(input)).toThrow(/^BETTER_AUTH_SECRET_FILE(?!.*sensitive-path)/)
      expect(() => parseEnv({ ...input, BETTER_AUTH_SECRET_FILE: 'relative' })).toThrow(/绝对路径/)
      await Promise.all(
        ['', '   ', 'secret\nvalue', 'secret\0value'].map(async (value, i) => {
          const file = path + i
          await writeFile(file, value)
          expect(() => parseEnv({ ...input, BETTER_AUTH_SECRET_FILE: file })).toThrow(
            /^BETTER_AUTH_SECRET_FILE 必须是非空单行凭证$/,
          )
        }),
      )
      await writeFile(path, productionOverrides.BETTER_AUTH_SECRET + '\r\n')
      expect(parseEnv(input).BETTER_AUTH_SECRET).toBe(productionOverrides.BETTER_AUTH_SECRET)
      expect(input.BETTER_AUTH_SECRET).toBeUndefined()
      expect(() => parseEnv({ ...input, [key]: 'other' })).toThrow(/重复配置/)
      await writeFile(path, base.S3_SECRET_ACCESS_KEY!)
      expect(() =>
        parseEnv({
          ...base,
          ...productionOverrides,
          S3_SECRET_ACCESS_KEY: undefined,
          S3_SECRET_ACCESS_KEY_FILE: path,
        }),
      ).toThrow(/S3_SECRET_ACCESS_KEY/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('默认使用 Redis，显式选择 PostgreSQL 后允许省略地址，生产拒绝内嵌引擎', async () => {
    const base = {
      ...parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8')),
      ...productionOverrides,
      STATE_PROVIDER: undefined,
    }
    expect(parseEnv(base).STATE_PROVIDER).toBe('redis')
    expect(() => parseEnv({ ...base, REDIS_URL: undefined })).toThrow(/REDIS_URL/)
    expect(parseEnv({ ...base, REDIS_URL: undefined, STATE_PROVIDER: 'postgres' }).REDIS_URL).toBe(
      '',
    )
    expect(() => parseEnv({ ...base, HATCHET_PROVIDER: 'embedded' })).toThrow(/HATCHET_PROVIDER/)
  })
  it('运行模式必须显式配置，只有开发和测试可以使用 Stub', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    for (const mode of [undefined, '', 'staging']) {
      expect(() => parseEnv({ ...base, NODE_ENV: mode })).toThrow(/NODE_ENV/)
    }
    for (const mode of ['development', 'test']) {
      const env = parseEnv({ ...base, NODE_ENV: mode })
      expect(env.CAPTCHA_PROVIDER).toBe('stub')
      expect(env.HATCHET_PROVIDER).toBe('stub')
    }
  })

  it('本地两步验证默认关闭，关闭时不能同时要求角色强制绑定', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    expect(parseEnv(base)).toMatchObject({ AUTH_2FA_POLICY: 'disabled', AUTH_2FA_ROLES: [] })
    expect(() => parseEnv({ ...base, AUTH_2FA_ROLES: 'admin' })).toThrow(/AUTH_2FA_ROLES/)
    expect(
      parseEnv({ ...base, AUTH_2FA_POLICY: 'optional', AUTH_2FA_ROLES: 'admin, dept_manager' })
        .AUTH_2FA_ROLES,
    ).toEqual(['admin', 'dept_manager'])
    expect(() => parseEnv({ ...base, AUTH_2FA_POLICY: 'admins' })).toThrow(/AUTH_2FA_POLICY/)
    expect(() => parseEnv({ ...base, AUTH_2FA_ROLES: 'admin,,' })).toThrow(/AUTH_2FA_ROLES/)
  })

  it('生产环境本地超管默认关闭两步验证，显式强制策略仍生效', async () => {
    const base = {
      ...parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8')),
      ...productionOverrides,
    }
    const admin = { isSuperAdmin: true, roles: [] }
    const defaults = parseEnv(base)
    expect(requiresTwoFactor(admin, defaults)).toBe(false)
    expect(defaults).toMatchObject({ AUTH_2FA_POLICY: 'disabled', AUTH_2FA_ROLES: [] })
    for (const policy of ['super-admin', 'all']) {
      expect(requiresTwoFactor(admin, parseEnv({ ...base, AUTH_2FA_POLICY: policy }))).toBe(true)
    }
  })

  it('阻断清单损坏时拒绝启动，开户和改密共用 NFKC 整串摘要且保留空格', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const dir = await mkdtemp(join(tmpdir(), 'verluma-blocklist-'))
    const file = join(dir, 'passwords.sha256')
    try {
      const options = { ...base, AUTH_PASSWORD_BLOCKLIST_FILE: file }
      const load = () => Effect.runPromise(Effect.provide(EnvService, EnvService.layer(options)))
      await expect(load()).rejects.toThrow(/AUTH_PASSWORD_BLOCKLIST_FILE/)
      await writeFile(file, 'invalid')
      await expect(load()).rejects.toThrow(/AUTH_PASSWORD_BLOCKLIST_FILE/)
      const password = 'Compromised-Example!'
      await writeFile(file, createHash('sha256').update(password).digest('hex') + '\n')
      const env = await load()
      const hash = (value: string, field: 'password' | 'newPassword') =>
        hashNewPassword(value, field).pipe(Effect.provideService(EnvService, env))
      const denied = await Promise.all(
        (['password', 'newPassword'] as const).map((field) =>
          Effect.runPromise(Effect.flip(hash('Ｃompromised-Example!', field))),
        ),
      )
      expect(denied.map(({ code }) => code)).toEqual(['VALIDATION_ERROR', 'VALIDATION_ERROR'])
      expect(JSON.stringify(denied)).not.toContain(password)
      expect(await Effect.runPromise(hash(' ' + password, 'newPassword'))).toBeTruthy()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('开发环境会话期限默认闲置 7 天、最长 30 天，允许显式缩短', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    expect(parseEnv(base)).toMatchObject({
      AUTH_SESSION_IDLE_SECONDS: 604800,
      AUTH_SESSION_MAX_SECONDS: 2592000,
    })
    expect(
      parseEnv({ ...base, AUTH_SESSION_IDLE_SECONDS: '600', AUTH_SESSION_MAX_SECONDS: '3600' }),
    ).toMatchObject({
      AUTH_SESSION_IDLE_SECONDS: 600,
      AUTH_SESSION_MAX_SECONDS: 3600,
    })
    expect(() => parseEnv({ ...base, AUTH_SESSION_IDLE_SECONDS: '604801' })).toThrow(
      /AUTH_SESSION_IDLE_SECONDS/,
    )
    expect(() => parseEnv({ ...base, AUTH_SESSION_MAX_SECONDS: '2592001' })).toThrow(
      /AUTH_SESSION_MAX_SECONDS/,
    )
  })

  it.each(['production', 'test'])('%s 会话期限保留原默认值和限制', async (mode) => {
    const base = {
      ...parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8')),
      ...productionOverrides,
      NODE_ENV: mode,
    }
    expect(() => parseEnv({ ...base, AUTH_SESSION_IDLE_SECONDS: '3601' })).toThrow(
      /AUTH_SESSION_IDLE_SECONDS/,
    )
    expect(parseEnv(base)).toMatchObject({
      AUTH_SESSION_IDLE_SECONDS: 900,
      AUTH_SESSION_MAX_SECONDS: 28800,
    })
    expect(() => parseEnv({ ...base, AUTH_SESSION_IDLE_SECONDS: '0' })).toThrow(
      /AUTH_SESSION_IDLE_SECONDS/,
    )
    expect(() => parseEnv({ ...base, AUTH_SESSION_MAX_SECONDS: '86401' })).toThrow(
      /AUTH_SESSION_MAX_SECONDS/,
    )
    expect(() => parseEnv({ ...base, AUTH_SESSION_MAX_SECONDS: '300' })).toThrow(
      /AUTH_SESSION_IDLE_SECONDS/,
    )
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

  it('Webhook 默认关闭，启动时校验密钥格式、端点 ID 和轮换算法', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const secret = 'whsec_' + Buffer.alloc(32, 17).toString('base64')
    const publicKey = 'whpk_uWKK13PfwqyOgrqT0OrWKcS2uVD7e89+oUKnkoPjx7w='
    expect(parseEnv(base)).toMatchObject({
      WEBHOOK_PROVIDER_NAME: 'standard',
      WEBHOOK_VERIFICATION_KEY: '',
    })
    for (const invalid of [
      { WEBHOOK_VERIFICATION_KEY: ' '.repeat(32) },
      { WEBHOOK_VERIFICATION_KEY: secret, BETTER_AUTH_SECRET: secret },
      { WEBHOOK_PREVIOUS_VERIFICATION_KEY: secret },
      { WEBHOOK_VERIFICATION_KEY: publicKey },
      { WEBHOOK_VERIFICATION_KEY: secret, WEBHOOK_ENDPOINT_ID: 'ep_1' },
      {
        WEBHOOK_VERIFICATION_KEY: publicKey,
        WEBHOOK_ENDPOINT_ID: 'ep_1',
        WEBHOOK_PREVIOUS_VERIFICATION_KEY: secret,
      },
      { WEBHOOK_VERIFICATION_KEY: secret, WEBHOOK_PREVIOUS_VERIFICATION_KEY: secret },
    ]) {
      expect(() => parseEnv({ ...base, ...invalid })).toThrow(/WEBHOOK_VERIFICATION_KEY/)
    }
    expect(parseEnv({ ...base, WEBHOOK_VERIFICATION_KEY: secret }).WEBHOOK_VERIFICATION_KEY).toBe(
      secret,
    )
    expect(
      parseEnv({ ...base, WEBHOOK_VERIFICATION_KEY: publicKey, WEBHOOK_ENDPOINT_ID: 'ep_1' })
        .WEBHOOK_ENDPOINT_ID,
    ).toBe('ep_1')
  })

  it('生产环境拒绝人机验证和 Hatchet 的 Stub 配置', async () => {
    const base = parseDotEnvFile(await readFile(ENV_EXAMPLE_PATH, 'utf8'))
    const prod = { ...base, NODE_ENV: 'production' }
    expect(() => parseEnv(prod)).toThrow(/HATCHET_PROVIDER/)
    expect(
      parseEnv({ ...base, ...productionOverrides, CAPTCHA_PROVIDER: undefined }).CAPTCHA_PROVIDER,
    ).toBe('cap')
    const configured = {
      ...prod,
      ...productionOverrides,
      BETTER_AUTH_SECRET: base.BETTER_AUTH_SECRET,
      CAPTCHA_PROVIDER: 'cap',
      HATCHET_PROVIDER: 'real',
      HATCHET_CLIENT_TOKEN: 'test-engine-token',
      AI_MODELS_JSON: productionOverrides.AI_MODELS_JSON,
    }
    expect(() => parseEnv(configured)).toThrow(/BETTER_AUTH_SECRET/)
    const secrets = { ...configured, BETTER_AUTH_SECRET: 'test-auth-'.repeat(5) }
    expect(() =>
      parseEnv({
        ...secrets,
        WEBHOOK_VERIFICATION_KEY: 'dev-only-webhook-hmac-secret-32-chars-min',
      }),
    ).toThrow(/WEBHOOK_VERIFICATION_KEY/)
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

  it('.env.example 保留运行必填项、本地迁移连接和已安装文件模块的安全预算', async () => {
    const { DATABASE_MIGRATE_URL, VERLUMA_CONFIG_FILE, ...runtime } = parseDotEnvFile(
      await readFile(ENV_EXAMPLE_PATH, 'utf8'),
    )
    expect(DATABASE_MIGRATE_URL).toBeTruthy()
    // 完整预算由文件模块自身的启动与模板测试校验。裁剪后无需该变量。
    expect(() => parseEnv({ ...runtime, VERLUMA_CONFIG_FILE })).not.toThrow()
    for (const key of Object.keys(runtime)) {
      const withoutKey = { ...runtime, [key]: undefined }
      expect(() => parseEnv(withoutKey), `${key} 可以从模板省略`).toThrow(new RegExp(key))
    }

    const env = parseEnv(runtime)
    expect(env.HATCHET_WORKER_SLOTS).toBe(16)
    expect(() => parseEnv({ ...runtime, HATCHET_WORKER_SLOTS: '0' })).toThrow(
      /HATCHET_WORKER_SLOTS/,
    )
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
    const legacy = parseEnv({ ...base, HATCHET_DASHBOARD_URL: 'not-a-url', LOG_LEVEL: 'debug' })
    expect(legacy).not.toHaveProperty('HATCHET_DASHBOARD_URL')
    expect(legacy).not.toHaveProperty('LOG_LEVEL')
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
