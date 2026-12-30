import { assert, describe, it } from '@effect/vitest'
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect'
import { Spy } from 'effect/testing'
import { z } from 'zod'

import { CurrentTx } from '#infra/db.layer'
import { RedisService } from '#infra/redis.layer'
import { redisLayerStub } from '#testing/stubs/index'

import { applyTtlJitter, cachedJson, invalidateCacheKeys, invalidateCachePrefix } from './cache.ts'

// 只观察进程内合并，避免 Redis 写回后命中掩盖多次回源。
const cacheMissRedis = Effect.gen(function* () {
  const redis = yield* RedisService.pipe(Effect.provide(redisLayerStub()))
  return RedisService.of({
    ...redis,
    getOrSetJson: (_key, _schema, _options, loader) =>
      Effect.flatMap(CurrentTx, (tx) => (tx ? Effect.die('事务不得读写共享缓存') : loader)),
  })
})

function read(redis: RedisService['Service'], key: string, loader: Effect.Effect<string>) {
  return cachedJson(key, z.string(), { ttlSeconds: 60 }, loader).pipe(
    Effect.provideService(RedisService, redis),
  )
}

describe('shared/cache（Singleflight 与 TTL 随机抖动）', () => {
  it('applyTtlJitter 保持小 TTL 不退化为 0 且大 TTL 落在 ±10% 区间', () => {
    assert.strictEqual(applyTtlJitter(1, 0), 1)
    assert.strictEqual(applyTtlJitter(0, 0), 0)
    assert.strictEqual(applyTtlJitter(100, 0), 90)
    assert.strictEqual(applyTtlJitter(100, 0.5), 100)
    assert.strictEqual(applyTtlJitter(100, 1), 110)
  })

  it.effect('不同 Redis 实例的同名键独立回源，各实例内部仍合并', () =>
    Effect.gen(function* () {
      const a = yield* cacheMissRedis
      const b = yield* cacheMissRedis
      const gate = yield* Deferred.make<void>()
      const calls: string[] = []
      const start = (redis: RedisService['Service'], value: string) =>
        Effect.forkChild(
          read(
            redis,
            'shared',
            Effect.gen(function* () {
              calls.push(value)
              yield* Deferred.await(gate)
              return value
            }),
          ),
          { startImmediately: true },
        )
      const requests = [
        yield* start(a, 'A'),
        yield* start(b, 'B'),
        yield* start(a, 'A'),
        yield* start(b, 'B'),
      ]
      yield* Deferred.succeed(gate, undefined)
      assert.deepStrictEqual(yield* Effect.forEach(requests, Fiber.join), ['A', 'B', 'A', 'B'])
      assert.deepStrictEqual(calls, ['A', 'B'])
    }),
  )

  it.effect.each(['首请求', '等待者'])('中断%s后，剩余请求仍合并回源', (target) =>
    Effect.gen(function* () {
      const redis = yield* cacheMissRedis
      const gate = yield* Deferred.make<void>()
      let sequence = 0
      const loader = Spy.effect(
        Effect.gen(function* () {
          const index = ++sequence
          yield* Deferred.await(gate)
          return String(index)
        }),
      )
      const request = read(redis, 'cancel', loader)
      const leader = yield* Effect.forkChild(request, { startImmediately: true })
      const follower = yield* Effect.forkChild(request, { startImmediately: true })
      const another = yield* Effect.forkChild(request, { startImmediately: true })
      const [cancelled, remaining] = target === '首请求' ? [leader, follower] : [follower, leader]
      yield* Fiber.interrupt(cancelled)
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(cancelled)))
      // 首请求退出时让所有等待者先接收中断通知，再放行回源。
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
      yield* Deferred.succeed(gate, undefined)
      const expected = target === '首请求' ? 2 : 1
      assert.strictEqual(yield* Fiber.join(remaining), String(expected))
      assert.strictEqual(yield* Fiber.join(another), String(expected))
      const runs = Spy.runs(loader)
      assert.lengthOf(runs, expected)
      if (target === '首请求') {
        const first = runs[0]!.exit
        assert.isDefined(first)
        assert.isTrue(Exit.isFailure(first) && Cause.hasInterruptsOnly(first.cause))
      }
      assert.strictEqual(runs.at(-1)?.exit?._tag, 'Success')
      assert.strictEqual(yield* request, String(expected + 1))
    }),
  )

  it.effect.each(['键', '前缀'])('按%s失效后，新请求不复用在途旧读，旧读也不能覆盖新缓存', (by) =>
    Effect.gen(function* () {
      const key = 'param:site'
      const gate = yield* Deferred.make<void>()
      const old = by === '键' ? 'old' : null
      const load = (loader: Effect.Effect<string | null>) =>
        cachedJson(key, z.string(), { ttlSeconds: 60 }, loader)
      const pending = yield* Effect.forkChild(load(Deferred.await(gate).pipe(Effect.as(old))), {
        startImmediately: true,
      })
      yield* by === '键' ? invalidateCacheKeys(key) : invalidateCachePrefix('param:')
      const current = yield* Effect.forkChild(load(Effect.succeed('new')), {
        startImmediately: true,
      })
      yield* Deferred.succeed(gate, undefined)
      assert.strictEqual(yield* Fiber.join(pending), old)
      assert.deepStrictEqual(
        [yield* Fiber.join(current), yield* load(Effect.succeed('miss'))],
        ['new', 'new'],
      )
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('事务中跳过同键在途请求，在事务所属 Fiber 上回源', () =>
    Effect.gen(function* () {
      const redis = yield* cacheMissRedis
      const gate = yield* Deferred.make<void>()
      const pending = yield* Effect.forkChild(
        read(redis, 'tx', Deferred.await(gate).pipe(Effect.as('outside'))),
        { startImmediately: true },
      )
      const ownerFiberId = yield* Effect.fiberId
      // 即使事务误等在途请求，也让它拿到错误值并触发断言，避免测试挂起。
      yield* Effect.forkChild(Deferred.succeed(gate, undefined))
      const result = yield* read(redis, 'tx', Effect.fiberId.pipe(Effect.map(String))).pipe(
        Effect.provideService(CurrentTx, {
          ownerFiberId,
          savepointCounter: { current: 0 },
          afterCommitHooks: [],
        }),
      )
      assert.strictEqual(result, String(ownerFiberId))
      assert.strictEqual(yield* Fiber.join(pending), 'outside')
    }),
  )

  it.effect('两个实例合计 1024 个键时仅跳过新键，已有键仍可合并，释放后恢复容量', () =>
    Effect.gen(function* () {
      const a = yield* cacheMissRedis
      const b = yield* cacheMissRedis
      const gate = yield* Deferred.make<void>()
      let calls = 0
      const start = (redis: RedisService['Service'], key: string) =>
        Effect.forkChild(
          read(
            redis,
            key,
            Effect.gen(function* () {
              calls += 1
              yield* Deferred.await(gate)
              return key
            }),
          ),
          { startImmediately: true },
        )
      const first = yield* start(a, '0')
      const requests = []
      for (let index = 1; index < 1024; index += 1) {
        requests.push(yield* start(index % 2 === 0 ? a : b, String(index)))
      }
      requests.push(yield* start(b, '1023'), yield* start(b, 'new'), yield* start(b, 'new'))
      assert.strictEqual(calls, 1026)
      yield* Fiber.interrupt(first)
      requests.push(yield* start(b, 'again'), yield* start(b, 'again'))
      assert.strictEqual(calls, 1027)
      yield* Deferred.succeed(gate, undefined)
      yield* Effect.forEach(requests, Fiber.join, { discard: true })
    }),
  )

  it.effect('同 key 并发未命中时 Singleflight 仅回源一次且结束后释放', () =>
    Effect.gen(function* () {
      const schema = z.object({ value: z.string() })
      const gate = Promise.withResolvers<void>()

      const loader = Spy.effect(
        Effect.gen(function* () {
          yield* Effect.promise(() => gate.promise)
          return { value: 'ok' }
        }),
      )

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

      assert.deepStrictEqual(
        Spy.runs(loader).map(({ exit }) => exit?._tag),
        ['Success'],
      )
      assert.strictEqual(results.length, 20)
      for (const item of results) {
        assert.deepStrictEqual(item, { value: 'ok' })
      }
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('Singleflight 回源失败时并发请求共享同一次失败且不泄漏挂起状态', () =>
    Effect.gen(function* () {
      const schema = z.object({ value: z.string() })
      const gate = Promise.withResolvers<void>()

      const failingLoader = Spy.effect(
        Effect.gen(function* () {
          yield* Effect.promise(() => gate.promise)
          return yield* Effect.fail('DB_DOWN' as const)
        }),
      )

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

      assert.deepStrictEqual(
        Spy.runs(failingLoader).map(({ exit }) => exit?._tag),
        ['Failure'],
      )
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
