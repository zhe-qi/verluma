import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'

import { drainCleanupBatches } from './batch-cleanup.ts'

describe('有界分批清理', () => {
  it.effect('累加删除数，遇到不足一批的结果立即退出', () =>
    Effect.gen(function* () {
      const limits: number[] = []
      const deleted = yield* drainCleanupBatches((limit) =>
        Effect.sync(() => {
          limits.push(limit)
          return limits.length === 1 ? limit : 17
        }),
      )
      assert.deepEqual(limits, [500, 500])
      assert.equal(deleted, 517)
    }),
  )

  it.effect('所有批次均满时限制单次运行的上限', () =>
    Effect.gen(function* () {
      assert.equal(yield* drainCleanupBatches(Effect.succeed), 10_000)
    }),
  )

  it.effect('批次失败后停止并透传错误', () =>
    Effect.gen(function* () {
      let attempts = 0
      const failure = yield* Effect.flip(
        drainCleanupBatches((limit) => {
          attempts += 1
          return attempts === 2 ? Effect.fail('数据库不可用') : Effect.succeed(limit)
        }),
      )
      assert.equal(failure, '数据库不可用')
      assert.equal(attempts, 2)
    }),
  )
})
