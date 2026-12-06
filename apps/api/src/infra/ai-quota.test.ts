// oxlint-disable vitest/no-standalone-expect -- @effect/vitest 的断言位于 it.effect 的 Effect 生成器中。
import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { it } from '@effect/vitest'
import { Clock, Effect, Layer } from 'effect'
import { expect } from 'vitest'

import { appError } from '#shared/errors'

import { acquireAiStream } from './ai-quota.ts'
import { RedisService, type RedisServiceShape } from './redis.layer.ts'

const testRedis = process.env.VERLUMA_AI_TEST_REDIS_URL
const layer = testRedis ? RedisService.layerLive(testRedis) : RedisService.layerStub()

/** 强制走无 Redis 客户端的进程内回退路径，保证失败关闭与预留语义在 Stub/Live 下断言一致。 */
const fallbackLayer = Effect.gen(function* () {
  const base = yield* RedisService.pipe(Effect.provide(RedisService.layerStub()))
  return Layer.succeed(RedisService, { ...base, rawClient: undefined })
})

const quotaKeyOf = (actor: string, now: number) =>
  `ai:quota:${actor}:${Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)}`

it.effect('按用户原子分配两个流槽，结算用量并限制滚动一分钟内的对话次数', () =>
  Effect.gen(function* () {
    const actor = randomUUID()
    const acquire = acquireAiStream(actor, 60_000, 100)
    const first = yield* acquire
    const second = yield* acquire
    expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
    yield* first(50)
    yield* second(50)
    expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')

    const unlimited = acquireAiStream(actor, 60_000, 0)
    yield* Effect.forEach(
      Array.from({ length: 18 }),
      () =>
        Effect.gen(function* () {
          const finish = yield* unlimited
          yield* finish(500)
        }),
      { concurrency: 1, discard: true },
    )
    expect((yield* Effect.flip(unlimited)).code).toBe('RATE_LIMITED')
    const other = yield* acquireAiStream(randomUUID(), 60_000, 100)
    yield* other(0)
  }).pipe(Effect.provide(layer)),
)

it.effect('配额键被写坏时失败关闭，绝不放行', () =>
  Effect.gen(function* () {
    const fallback = yield* fallbackLayer
    yield* Effect.gen(function* () {
      const redis = yield* RedisService
      const actor = randomUUID()
      const quotaKey = quotaKeyOf(actor, yield* Clock.currentTimeMillis)
      for (const corrupted of ['NaN', 'bad', '-1', '1.5']) {
        yield* redis.set(quotaKey, corrupted, 60)
        expect(yield* Effect.flip(acquireAiStream(actor, 60_000, 100))).toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
        })
        // 失败关闭时不得用脏值继续回写
        expect(yield* redis.get(quotaKey)).toBe(corrupted)
      }
    }).pipe(Effect.provide(fallback))
  }),
)

it.effect('结算值收敛为有限非负整数，脏值不写坏日额度', () =>
  Effect.gen(function* () {
    const fallback = yield* fallbackLayer
    yield* Effect.gen(function* () {
      const redis = yield* RedisService
      const actor = randomUUID()
      const quotaKey = quotaKeyOf(actor, yield* Clock.currentTimeMillis)
      const acquire = acquireAiStream(actor, 60_000, 100)
      const zero = yield* acquire
      yield* zero(Number.NaN)
      expect(yield* redis.get(quotaKey)).toBeNull()
      const first = yield* acquire
      yield* first(60.9)
      expect(yield* redis.get(quotaKey)).toBe('60')
      const second = yield* acquire
      yield* second(50.2)
      expect(yield* redis.get(quotaKey)).toBe('110')
      expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
    }).pipe(Effect.provide(fallback))
  }),
)

it.effect('按估算令牌预留下一步额度，结算按差额回补且不写负值', () =>
  Effect.gen(function* () {
    const fallback = yield* fallbackLayer
    yield* Effect.gen(function* () {
      const redis = yield* RedisService
      const actor = randomUUID()
      const quotaKey = quotaKeyOf(actor, yield* Clock.currentTimeMillis)
      const acquire = acquireAiStream(actor, 60_000, 100, 60)
      const first = yield* acquire
      const second = yield* acquire
      // 两路并发先各自预留 60，后续流立刻看到 120 而不再放行
      expect(yield* redis.get(quotaKey)).toBe('120')
      expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
      yield* first(10)
      expect(yield* redis.get(quotaKey)).toBe('70')
      yield* second(0)
      expect(yield* redis.get(quotaKey)).toBe('10')
      const third = yield* acquire
      expect(yield* redis.get(quotaKey)).toBe('70')
      yield* redis.set(quotaKey, '0', 60)
      yield* third(0)
      expect(yield* redis.get(quotaKey)).toBe('0')
    }).pipe(Effect.provide(fallback))
  }),
)

it.effect('配额写入失败仍归还活跃槽位', () =>
  Effect.gen(function* () {
    const base = yield* RedisService.pipe(Effect.provide(RedisService.layerStub()))
    const failing = Layer.succeed(RedisService, {
      ...base,
      rawClient: undefined,
      set: () => Effect.fail(appError('INTERNAL_SERVER_ERROR')),
    } satisfies RedisServiceShape)
    yield* Effect.gen(function* () {
      const actor = randomUUID()
      const acquire = acquireAiStream(actor, 60_000, 1_000)
      const first = yield* acquire
      const second = yield* acquire
      expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
      expect((yield* Effect.flip(first(100))).code).toBe('INTERNAL_SERVER_ERROR')
      // 写失败也释放槽位：还能再开一路，且两槽上限依旧生效
      const third = yield* acquire
      expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
      yield* third(0)
      yield* second(0)
    }).pipe(Effect.provide(failing))
  }),
)
