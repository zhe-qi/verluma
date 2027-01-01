import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'

import { Effect } from 'effect'
import { afterEach, expect, it, vi } from 'vitest'

import { resolveWorkspacePath } from '#shared/workspace-path'

import {
  deploymentBudget,
  fileTaskOptions,
  transferPolicy,
  verifyTransferPolicy,
} from './transfer-policy.ts'

afterEach(() => vi.unstubAllEnvs())

it('开发模板提供可装载的文件预算，不依赖测试环境兜底值', async () => {
  const env = parseEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
  vi.stubEnv('NODE_ENV', 'development')
  vi.stubEnv('VERLUMA_CONFIG_FILE', env['VERLUMA_CONFIG_FILE'])
  vi.stubEnv('VERLUMA_TRANSFER_BUDGET', undefined)
  vi.stubEnv('HATCHET_WORKER_SLOTS', env['HATCHET_WORKER_SLOTS'])
  expect(deploymentBudget()?.slotCost).toBe(4)
  vi.stubEnv('VERLUMA_DEV_LITE', '1')
  expect(deploymentBudget()).toBeUndefined()
})

it('缺失安全预算不准入，非法或永远无法调度的部署在启动时失败', () => {
  const config = deploymentBudget()!
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('VERLUMA_TRANSFER_BUDGET', '')
  expect(deploymentBudget()).toBeUndefined()
  expect(Effect.runSync(Effect.flip(transferPolicy('users'))).retryable).toBe(false)
  vi.stubEnv('HATCHET_WORKER_SLOTS', '16')
  for (const value of [
    '{',
    ...[
      { slotCost: 17 },
      { maxProcesses: 1 },
      { maxFieldBytes: config.maxRecordBytes + 1 },
      { unrecognized: 0 },
    ].map((v) => JSON.stringify({ ...config, ...v })),
  ]) {
    vi.stubEnv('VERLUMA_TRANSFER_BUDGET', value)
    expect(deploymentBudget).toThrow(/VERLUMA_TRANSFER_BUDGET/u)
  }
})

it('调度容量变更不修改冻结的业务限额，收紧安全预算或任务版本不符要求重新验证', async () => {
  const config = deploymentBudget()!
  const frozen = await Effect.runPromise(transferPolicy('users'))
  vi.stubEnv(
    'VERLUMA_TRANSFER_BUDGET',
    JSON.stringify({ ...config, maxRuns: 1, maxCells: config.maxCells + 1 }),
  )
  expect(fileTaskOptions('exports').concurrency.maxRuns).toBe(1)
  expect(await Effect.runPromise(verifyTransferPolicy('users', frozen))).toEqual({
    ...frozen,
    maxRuns: 1,
  })
  for (const invalid of [
    { ...frozen, version: 2 },
    { ...frozen, kind: 'imports' },
    { ...frozen, maxCells: config.maxCells + 2 },
  ]) {
    expect(Effect.runSync(Effect.flip(verifyTransferPolicy('users', invalid))).code).toBe(
      'STATE_TRANSITION_CONFLICT',
    )
  }
  vi.stubEnv('VERLUMA_TRANSFER_BUDGET', JSON.stringify({ ...config, quotas: { users: 500 } }))
  expect((await Effect.runPromise(Effect.flip(verifyTransferPolicy('users', frozen)))).code).toBe(
    'STATE_TRANSITION_CONFLICT',
  )
  expect(await Effect.runPromise(transferPolicy('users'))).toMatchObject({ maxRows: 500 })
})
