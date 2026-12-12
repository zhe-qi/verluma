import { Effect } from 'effect'
import { beforeAll, expect, it } from 'vitest'

import { ModuleRegistry, createModuleRegistry } from '#shared/module-manifest'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'

import { getDashboardOpsStats } from './service.ts'

let harness: Awaited<ReturnType<typeof createPgliteTestHarness>>
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
})

it('仅安装核心模块时运维统计不访问可选表', async () => {
  const stats = await Effect.runPromise(
    getDashboardOpsStats({ range: '7d' }).pipe(
      Effect.provideService(ModuleRegistry, createModuleRegistry([], ['dashboard'])),
      Effect.provide(harness.dbLayer),
      Effect.provide(redisLayerStub()),
    ),
  )
  expect(stats.asyncHealthKpi.numericValue).toBe(0)
  expect(stats.healthRadar.find((item) => item.key === 'notice_reach')?.current).toBe(0)
})
