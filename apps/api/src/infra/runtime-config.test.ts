import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv as parseDotEnv } from 'node:util'

import { expect, it, onTestFinished } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import { parseEnv } from './env.ts'
import { configuredSource } from './runtime-config.ts'

async function source(config: unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-config-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  await writeFile(file, JSON.stringify(config))
  return {
    ...parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8')),
    VERLUMA_CONFIG_FILE: file,
  }
}

it('文件配置进入原有认证、企业和日志校验，保留未指定字段的旧变量', async () => {
  const input = await source({
    auth: {
      twoFactorPolicy: 'optional',
      twoFactorRoles: ['auditor'],
      sessionIdleSeconds: 300,
      sessionMaxSeconds: 600,
    },
    enterprise: { grantTtlSeconds: 60, syncBatchSize: 15, expansionThreshold: 3 },
    logging: { drainTimeoutMs: 2000 },
  })
  expect(parseEnv(input)).toMatchObject({
    AUTH_2FA_POLICY: 'optional',
    AUTH_2FA_ROLES: ['auditor'],
    AUTH_SESSION_IDLE_SECONDS: 300,
    AUTH_SESSION_MAX_SECONDS: 600,
    ENTERPRISE_GRANT_TTL_SECONDS: 60,
    ENTERPRISE_SYNC_BATCH_SIZE: 15,
    ENTERPRISE_EXPANSION_THRESHOLD: 3,
    LOG_DRAIN_TIMEOUT_MS: 2000,
  })
  expect(() => parseEnv({ ...input, AUTH_2FA_POLICY: 'disabled' })).toThrow(/AUTH_2FA_POLICY/)
  const invalid = await source({ auth: { sessionIdleSeconds: 900, sessionMaxSeconds: 600 } })
  expect(() => parseEnv(invalid)).toThrow(/AUTH_SESSION_IDLE_SECONDS/)
})

it('显式配置文件缺失、语法错误、未知字段和错误类型不能回退默认值', async () => {
  const inputs = await Promise.all(
    [
      { auth: { twoFactorPolcy: 'all' } },
      { auth: { twoFactorRoles: ['a,b'] } },
      { ai: { maxSteps: '5' } },
      { unknown: true },
    ].map(source),
  )
  for (const input of inputs) {
    expect(() => parseEnv(input)).toThrow(/VERLUMA_CONFIG_FILE/)
  }
  const input = await source({})
  await rm(input.VERLUMA_CONFIG_FILE)
  expect(() => parseEnv(input)).toThrow(/VERLUMA_CONFIG_FILE/)
  await writeFile(input.VERLUMA_CONFIG_FILE, '{"sensitive-example":')
  expect(() => parseEnv(input)).toThrow(/^VERLUMA_CONFIG_FILE(?!.*sensitive-example)/)
})

it('上下文的四份结构化配置保持原有格式，启动后固定同一快照', async () => {
  const context = {
    parser: { python: '/bin/python' },
    retrieval: { timeoutMs: 1000 },
    siliconflow: { ceilingCny: '5' },
    extractor: { timeoutMs: 5000 },
  }
  const input = await source({ context })
  const expected = Object.fromEntries(
    Object.entries(context).map(([key, value]) => [
      'CONTEXT_' + key.toUpperCase(),
      JSON.stringify(value),
    ]),
  )
  const env = parseEnv(input)
  expect(configuredSource(input)).toMatchObject(expected)
  await writeFile(input.VERLUMA_CONFIG_FILE, 'invalid')
  expect(parseEnv(input)).toEqual(env)
})
