import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { z } from 'zod'

import { redisLayerStub } from '#testing/stubs/index'

import { applyTtlJitter, cachedJson } from './cache.ts'

describe('shared/cache（Singleflight 与 TTL 随机抖动）', () => {
  it('applyTtlJitter 保持小 TTL 不退化为 0 且大 TTL 落在 ±10% 区间', () => {
    assert.strictEqual(applyTtlJitter(1, 0), 1)
    assert.strictEqual(applyTtlJitter(0, 0), 0)
    assert.strictEqual(applyTtlJitter(100, 0), 90)
    assert.strictEqual(applyTtlJitter(100, 0.5), 100)
    assert.strictEqual(applyTtlJitter(100, 1), 110)
  })

  it.effect('同 key 并发未命中时 Singleflight 仅回源一次且结束后释放', () =>
    Effect.gen(function* () {
      let loadCount = 0
      const schema = z.object({ value: z.string() })
      const gate = Promise.withResolvers<void>()

      const loader = Effect.gen(function* () {
        loadCount += 1
        yield* Effect.promise(() => gate.promise)
        return { value: 'ok' }
      })

      const [results] = yield* Effect.all(
        [
          Effect.all(
            Array.from({ length: 20 }, () =>
              cachedJson('cache:test:singleflight:ok', schema, { ttlSeconds: 60 }, loader),
            ),
            { concurrency: 20 },
          ),
          Effect.promise(async () => {
            await Promise.resolve()
            gate.resolve()
          }),
        ],
        { concurrency: 2 },
      )

      assert.strictEqual(loadCount, 1)
      assert.strictEqual(results.length, 20)
      for (const item of results) {
        assert.deepStrictEqual(item, { value: 'ok' })
      }
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('Singleflight 回源失败时并发请求共享同一次失败且不泄漏挂起状态', () =>
    Effect.gen(function* () {
      let loadCount = 0
      const schema = z.object({ value: z.string() })
      const gate = Promise.withResolvers<void>()

      const failingLoader = Effect.gen(function* () {
        loadCount += 1
        yield* Effect.promise(() => gate.promise)
        return yield* Effect.fail('DB_DOWN' as const)
      })

      const [errors] = yield* Effect.all(
        [
          Effect.all(
            Array.from({ length: 5 }, () =>
              cachedJson(
                'cache:test:singleflight:err',
                schema,
                { ttlSeconds: 60 },
                failingLoader,
              ).pipe(Effect.flip),
            ),
            { concurrency: 20 },
          ),
          Effect.promise(async () => {
            await Promise.resolve()
            gate.resolve()
          }),
        ],
        { concurrency: 2 },
      )

      assert.strictEqual(loadCount, 1)
      assert.deepStrictEqual(errors, ['DB_DOWN', 'DB_DOWN', 'DB_DOWN', 'DB_DOWN', 'DB_DOWN'])

      // 失败完成后应已从 inFlight 清理，后续恢复正常的请求可以重新回源
      const recovered = yield* cachedJson(
        'cache:test:singleflight:err',
        schema,
        { ttlSeconds: 60 },
        Effect.succeed({ value: 'recovered' }),
      )
      assert.deepStrictEqual(recovered, { value: 'recovered' })
    }).pipe(Effect.provide(redisLayerStub())),
  )
})
