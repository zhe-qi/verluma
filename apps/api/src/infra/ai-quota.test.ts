// oxlint-disable vitest/no-standalone-expect -- @effect/vitest 的断言位于 it.effect 的 Effect 生成器中。
import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect } from 'vitest'

import { acquireAiStream } from './ai-quota.ts'
import { RedisService } from './redis.layer.ts'

const testRedis = process.env.VERLUMA_AI_TEST_REDIS_URL
const layer = testRedis ? RedisService.layerLive(testRedis) : RedisService.layerStub()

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
