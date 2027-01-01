import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { expect, it } from 'vitest'

import { AiEnvSchema } from '../../apps/api/src/infra/ai/env.ts'
import { EnvSchema, runtimeSecretKeys } from '../../apps/api/src/infra/env.ts'
import { createSettings } from '../deploy/selection.mjs'

const read = (file) => readFileSync(resolve(import.meta.dirname, '../..', file), 'utf8')
const guide = read('apps/docs/content/docs/environment.mdx')
const example = read('.env.example')
const schemaKeys = new Set([
  ...Object.keys(EnvSchema.in.shape),
  ...Object.keys(AiEnvSchema.in.shape),
])
const settings = createSettings({ state: 'redis', storage: 'versitygw', cluster: false })

it('环境变量页覆盖 API、模型、部署向导和文件凭证', () => {
  const documented = new Set(Array.from(guide.matchAll(/`([A-Z][A-Z0-9_]+)`/g), (m) => m[1]))
  const keys = [
    ...schemaKeys,
    ...Object.keys(settings),
    ...runtimeSecretKeys.map((key) => key + '_FILE'),
    'AI_API_KEY_FILE',
  ]
  expect(keys.filter((key) => !documented.has(key))).toEqual([])
})

it('示例含注释的配置必须有说明，移除的变量不能重新出现在示例中', () => {
  const entries = Array.from(example.matchAll(/^(?:# *)?([A-Z][A-Z0-9_]+)=/gm), (m) => m[1])
  const retired = Array.from(guide.matchAll(/^\| `([A-Z0-9_]+)` \| 已移除/gm), (m) => m[1])
  expect(
    entries.filter((key) => !guide.includes('`' + key + '`') || retired.includes(key)),
  ).toEqual([])
  expect(new Set(entries).size).toBe(entries.length)
  // 仅供脚本、SDK 和可选模块使用的变量不进入 API 的 Zod 对象。
  const extra = new Set([
    'DATABASE_MIGRATE_URL',
    'DATABASE_PUSH_URL',
    'VGW_DEV_PORT',
    'VERLUMA_CONFIG_FILE',
    'VERLUMA_HATCHET_OFFLINE',
    'HATCHET_CLIENT_LOG_LEVEL',
    'AGENT_WRITES',
    'EXTERNAL_ENABLED',
  ])
  const allowed = new Set([
    ...schemaKeys,
    ...extra,
    ...runtimeSecretKeys.map((key) => key + '_FILE'),
    'AI_API_KEY_FILE',
  ])
  expect(entries.filter((key) => !allowed.has(key))).toEqual([])
})
