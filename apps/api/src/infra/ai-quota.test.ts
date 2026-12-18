// oxlint-disable vitest/no-standalone-expect -- @effect/vitest 的断言位于 it.effect 的 Effect 生成器中。
import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { it } from '@effect/vitest'
import { Clock, Effect, Layer } from 'effect'
import { expect } from 'vitest'

import { redisLayerStub } from '#testing/stubs/index'

import { AI_QUOTA_SCRIPTS, acquireAiStream, createInMemoryAiQuotaContext } from './ai-quota.ts'
import { RedisService, type RedisServiceShape } from './redis.layer.ts'

const quotaKeyOf = (actor: string, now: number) =>
  `ai:quota:${actor}:${Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)}`

/** 测试用内存 Redis Lua 模拟器：仅在测试内仿真配额 Lua 原子脚本，生产代码严格要求真实 Redis rawClient。 */
const createQuotaTestRedisLayer = (options?: { readonly failEvalOnSettle?: boolean }) =>
  Layer.effect(
    RedisService,
    Effect.gen(function* () {
      const base = yield* RedisService.pipe(Effect.provide(redisLayerStub()))
      const strings = new Map<string, string>()
      const hashes = new Map<string, Map<string, string>>()
      const sets = new Map<string, Set<string>>()
      const zsets = new Map<string, Map<string, number>>()

      const validateUsed = (quotaKey: string) => {
        const raw = strings.get(quotaKey)
        if (raw === undefined) {
          return 0
        }
        if (!/^\d+$/.test(raw)) {
          return -1
        }
        const used = Number(raw)
        return Number.isSafeInteger(used) && used >= 0 ? used : -1
      }

      const pruneAndSumInflight = (inflightKey: string, now: number) => {
        const map = hashes.get(inflightKey)
        if (!map) {
          return 0
        }
        let sum = 0
        for (const [field, val] of map.entries()) {
          const match = /^(\d+):(\d+)$/.exec(val)
          if (!match || Number(match[2]) <= now) {
            map.delete(field)
          } else {
            sum += Number(match[1])
          }
        }
        return sum
      }

      const fakeClient = {
        eval: async (script: string, _numKeys: number, ...args: Array<string | number>) => {
          if (script === AI_QUOTA_SCRIPTS.ACQUIRE_STREAM) {
            const [
              activeKey,
              rateKey,
              quotaKey,
              inflightKey,
              rawNow,
              rawTtl,
              rawBudget,
              rawRequestId,
              rawPrecheck,
            ] = args as [string, string, string, string, number, number, number, string, number]
            const now = Number(rawNow)
            const ttl = Number(rawTtl)
            const budget = Number(rawBudget)
            const requestId = String(rawRequestId)
            const precheck = Number(rawPrecheck) || 0
            const used = validateUsed(quotaKey)
            if (used < 0) {
              return -1
            }
            if (budget > 0) {
              const inflight = pruneAndSumInflight(inflightKey, now)
              if (used + inflight + precheck > budget) {
                return 86_400
              }
            }
            const active = zsets.get(activeKey) ?? new Map<string, number>()
            for (const [id, score] of active.entries()) {
              if (score <= now) {
                active.delete(id)
              }
            }
            if (active.size >= 2) {
              return Math.max(1, Math.ceil((Math.min(...active.values()) - now) / 1_000))
            }
            const rate = zsets.get(rateKey) ?? new Map<string, number>()
            for (const [id, score] of rate.entries()) {
              if (score <= now - 60_000) {
                rate.delete(id)
              }
            }
            if (rate.size >= 20) {
              return Math.max(1, Math.ceil((Math.min(...rate.values()) + 60_000 - now) / 1_000))
            }
            active.set(requestId, now + ttl)
            zsets.set(activeKey, active)
            rate.set(requestId, now)
            zsets.set(rateKey, rate)
            if (budget > 0 && precheck > 0) {
              const map = hashes.get(inflightKey) ?? new Map<string, string>()
              map.set(`${requestId}:precheck`, `${precheck}:${now + ttl}`)
              hashes.set(inflightKey, map)
            }
            return 0
          }
          if (script === AI_QUOTA_SCRIPTS.RESERVE_STEP) {
            const [
              quotaKey,
              inflightKey,
              settledKey,
              rawNow,
              rawTtl,
              rawBudget,
              rawRequestId,
              rawStepId,
              rawReserve,
            ] = args as [string, string, string, number, number, number, string, string, number]
            const now = Number(rawNow)
            const ttl = Number(rawTtl)
            const budget = Number(rawBudget)
            const requestId = String(rawRequestId)
            const stepId = String(rawStepId)
            const stepReserve = Number(rawReserve) || 0
            const used = validateUsed(quotaKey)
            if (used < 0) {
              return -1
            }
            if (sets.get(settledKey)?.has(stepId)) {
              return 0
            }
            const map = hashes.get(inflightKey) ?? new Map<string, string>()
            if (map.has(stepId)) {
              return 0
            }
            map.delete(`${requestId}:precheck`)
            hashes.set(inflightKey, map)
            if (budget > 0) {
              const inflight = pruneAndSumInflight(inflightKey, now)
              if (used + inflight + stepReserve > budget) {
                return 86_400
              }
              if (stepReserve > 0) {
                map.set(stepId, `${stepReserve}:${now + ttl}`)
              }
            }
            return 0
          }
          if (script === AI_QUOTA_SCRIPTS.SETTLE_STEP) {
            if (options?.failEvalOnSettle) {
              throw new Error('simulated redis settle failure')
            }
            const [quotaKey, inflightKey, settledKey, rawStepId, rawActual, rawRequestId] =
              args as [string, string, string, string, number, string]
            const stepId = String(rawStepId)
            const actual = Number(rawActual) || 0
            const requestId = String(rawRequestId)
            const settled = sets.get(settledKey) ?? new Set<string>()
            if (settled.has(stepId)) {
              return 0
            }
            const map = hashes.get(inflightKey)
            map?.delete(stepId)
            map?.delete(`${requestId}:precheck`)
            const used = validateUsed(quotaKey)
            if (used < 0) {
              return -1
            }
            if (actual > 0) {
              strings.set(quotaKey, String(used + actual))
            }
            settled.add(stepId)
            sets.set(settledKey, settled)
            return 0
          }
          if (script === AI_QUOTA_SCRIPTS.RELEASE_STREAM) {
            const [activeKey, inflightKey, rawRequestId] = args as [string, string, string]
            const requestId = String(rawRequestId)
            zsets.get(activeKey)?.delete(requestId)
            const map = hashes.get(inflightKey)
            if (map) {
              for (const field of map.keys()) {
                if (field.startsWith(`${requestId}:`)) {
                  map.delete(field)
                }
              }
            }
            return 0
          }
          throw new Error('unexpected Lua script in test')
        },
      }

      return {
        ...base,
        get: (key) => Effect.succeed(strings.get(key) ?? null),
        set: (key, value) =>
          Effect.sync(() => {
            strings.set(key, value)
          }),
        rawClient: fakeClient as never,
      } satisfies RedisServiceShape
    }),
  )

const testRedis = process.env.VERLUMA_AI_TEST_REDIS_URL
const layer = testRedis ? RedisService.layerLive(testRedis) : createQuotaTestRedisLayer()

it.effect('缺少真实 Redis 客户端时严格失败关闭，不再回退生产内存分支', () =>
  Effect.gen(function* () {
    const err = yield* Effect.flip(acquireAiStream(randomUUID(), 60_000, 100))
    expect(err).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', status: 500 })
  }).pipe(Effect.provide(redisLayerStub())),
)

it.effect('按用户原子分配两个流槽，限制每分钟速率，并释放活跃槽位', () =>
  Effect.gen(function* () {
    const actor = randomUUID()
    const acquire = acquireAiStream(actor, 60_000, 1_000)
    const first = yield* acquire
    const second = yield* acquire
    expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
    yield* first.release()
    yield* second.release()

    const unlimited = acquireAiStream(actor, 60_000, 0)
    yield* Effect.forEach(
      Array.from({ length: 18 }),
      () =>
        Effect.gen(function* () {
          const handle = yield* unlimited
          yield* handle.reserveStep(0, 100, 200)
          yield* handle.settleStep(0, 500)
          yield* handle.release()
        }),
      { concurrency: 1, discard: true },
    )
    expect((yield* Effect.flip(unlimited)).code).toBe('RATE_LIMITED')
    const other = yield* acquireAiStream(randomUUID(), 60_000, 100)
    yield* other.release()
  }).pipe(Effect.provide(layer)),
)

it.effect('配额键被写坏时在准入与步预留阶段均失败关闭，绝不放行', () =>
  Effect.gen(function* () {
    const redis = yield* RedisService
    for (const corrupted of ['NaN', 'bad', '-1', '1.5']) {
      const actor = randomUUID()
      const quotaKey = quotaKeyOf(actor, yield* Clock.currentTimeMillis)
      const stream = yield* acquireAiStream(actor, 60_000, 100)
      yield* redis.set(quotaKey, corrupted, 60)
      expect(yield* Effect.flip(acquireAiStream(actor, 60_000, 100))).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
      })
      expect(yield* Effect.flip(stream.reserveStep(0, 10, 20))).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
      })
      expect(yield* redis.get(quotaKey)).toBe(corrupted)
      yield* stream.release()
    }
  }).pipe(Effect.provide(layer)),
)

it.effect('结算值收敛为有限非负整数，相同步骤幂等结算绝不重复记账', () =>
  Effect.gen(function* () {
    const redis = yield* RedisService
    const actor = randomUUID()
    const quotaKey = quotaKeyOf(actor, yield* Clock.currentTimeMillis)
    const acquire = acquireAiStream(actor, 60_000, 150)

    const zero = yield* acquire
    yield* zero.settleStep(0, Number.NaN)
    yield* zero.release()
    expect(yield* redis.get(quotaKey)).toBeNull()

    const first = yield* acquire
    yield* first.reserveStep(0, 40, 20)
    yield* first.settleStep(0, 60.9)
    // 同一请求同一步骤重复结算必须幂等，不得二次累加
    yield* first.settleStep(0, 60.9)
    yield* first.release()
    expect(yield* redis.get(quotaKey)).toBe('60')

    const second = yield* acquire
    yield* second.reserveStep(0, 30, 20)
    yield* second.settleStep(0, 50.2)
    yield* second.release()
    expect(yield* redis.get(quotaKey)).toBe('110')
    expect((yield* Effect.flip(acquireAiStream(actor, 60_000, 150, 41))).code).toBe('RATE_LIMITED')
  }).pipe(Effect.provide(createQuotaTestRedisLayer())),
)

const budgetBoundary = Effect.gen(function* () {
  const redis = yield* RedisService
  const actor = randomUUID()
  const quotaKey = quotaKeyOf(actor, yield* Clock.currentTimeMillis)

  // 日预算 100：第一路准入预留 60，第二路需要 60（0 + 60 + 60 > 100）立即被拒
  const stream1 = yield* acquireAiStream(actor, 60_000, 100, 60)
  expect((yield* Effect.flip(acquireAiStream(actor, 60_000, 100, 60))).code).toBe('RATE_LIMITED')

  // 第二路仅需 40（0 + 60 + 40 <= 100）允许准入
  const stream2 = yield* acquireAiStream(actor, 60_000, 100, 40)

  // stream1 Step 0 正式预留（替换 precheck 60 -> step 0 = 50），实际结算 30
  expect(yield* stream1.reserveStep(0, 30, 20)).toBe(50)
  // 此时 used=0, inflight = 50(stream1) + 40(stream2) = 90；stream1 若此时再要 >10 会超额
  yield* stream1.settleStep(0, 30)
  expect(yield* redis.get(quotaKey)).toBe('30')

  // 此时 used=30, inflight=40(stream2)。stream1 Step 1 需要 35（30 + 40 + 35 = 105 > 100）必须被拒！
  expect((yield* Effect.flip(stream1.reserveStep(1, 15, 20))).code).toBe('RATE_LIMITED')
  // stream1 Step 1 若仅需 30（30 + 40 + 30 = 100 <= 100）放行
  expect(yield* stream1.reserveStep(1, 10, 20)).toBe(30)

  yield* stream1.settleStep(1, 25)
  yield* stream1.settleStep(1, 25)
  yield* stream1.release()
  yield* stream2.release()
  expect(yield* redis.get(quotaKey)).toBe('55')

  const third = yield* acquireAiStream(actor, 60_000, 100, 45)
  yield* third.reserveStep(0, 20, 25)
  yield* third.release()
  const afterRelease = yield* acquireAiStream(actor, 60_000, 100, 45)
  yield* afterRelease.release()
})
it.effect('模拟配额覆盖并发步预留、边界、重复结算与未结算释放', () =>
  budgetBoundary.pipe(Effect.provide(createQuotaTestRedisLayer())),
)

it.effect.skipIf(!testRedis)('真实 Redis Lua 允许恰好用满、拒绝超额并幂等结算和释放', () =>
  budgetBoundary.pipe(Effect.provide(layer)),
)

it.effect('结算写入失败时调用 release 仍归还活跃槽位与在途预留', () =>
  Effect.gen(function* () {
    const actor = randomUUID()
    const acquire = acquireAiStream(actor, 60_000, 1_000)
    const first = yield* acquire
    const second = yield* acquire
    expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
    yield* first.reserveStep(0, 50, 50)
    expect((yield* Effect.flip(first.settleStep(0, 100))).code).toBe('INTERNAL_SERVER_ERROR')
    yield* first.release()
    // 释放槽位后可再开一路，且两槽上限依旧生效
    const third = yield* acquireAiStream(actor, 60_000, 1_000, 1_000)
    expect((yield* Effect.flip(acquire)).code).toBe('RATE_LIMITED')
    yield* third.release()
    yield* second.release()
  }).pipe(Effect.provide(createQuotaTestRedisLayer({ failEvalOnSettle: true }))),
)

it.effect('dev:lite 显式注入进程内配额上下文时支持并发槽、在途预留与预算上限控制', () =>
  Effect.gen(function* () {
    const actor = randomUUID()
    const stream1 = yield* acquireAiStream(actor, 60_000, 100, 60)
    // 在途 60 + 新请求 60 > 100 触发限流
    expect((yield* Effect.flip(acquireAiStream(actor, 60_000, 100, 60))).code).toBe('RATE_LIMITED')
    const stream2 = yield* acquireAiStream(actor, 60_000, 100, 40)
    // 超过双流槽上限触发限流
    expect((yield* Effect.flip(acquireAiStream(actor, 60_000, 100, 0))).code).toBe('RATE_LIMITED')

    expect(yield* stream1.reserveStep(0, 20, 30)).toBe(50)
    yield* stream1.settleStep(0, 30)
    // 重复结算同一步骤保持幂等
    yield* stream1.settleStep(0, 30)
    // 此时 used=30 + stream2 inflight=40 + 35 = 105 > 100 被拒
    expect((yield* Effect.flip(stream1.reserveStep(1, 15, 20))).code).toBe('RATE_LIMITED')

    yield* stream1.release()
    yield* stream2.release()
    // 释放槽位后余量 70 可重新开启新流
    const stream3 = yield* acquireAiStream(actor, 60_000, 100, 70)
    yield* stream3.release()
  }).pipe(
    Effect.provide(
      Layer.merge(redisLayerStub(), Layer.succeedContext(createInMemoryAiQuotaContext())),
    ),
  ),
)

const predictionBudget = Effect.gen(function* () {
  const actor = randomUUID()
  const first = yield* acquireAiStream(actor, 2_000, 100, 10, 'prediction')
  const second = yield* acquireAiStream(actor, 2_000, 100, 20, 'prediction')
  expect((yield* Effect.flip(acquireAiStream(actor, 2_000, 100, 1, 'prediction'))).code).toBe(
    'RATE_LIMITED',
  )
  const chat = yield* acquireAiStream(actor, 60_000, 100, 70)
  expect((yield* Effect.flip(acquireAiStream(actor, 60_000, 100, 1))).code).toBe('RATE_LIMITED')
  yield* first.settleStep(0, 5)
  yield* first.release()
  yield* second.release()
  yield* chat.release()
  expect((yield* Effect.flip(acquireAiStream(actor, 60_000, 100, 96))).code).toBe('RATE_LIMITED')
})
it.effect('预测单独限流，共享聊天预算与在途预留', () =>
  predictionBudget.pipe(Effect.provide(createQuotaTestRedisLayer())),
)
it.effect('轻量开发环境的预测同样单独限流并共享预算', () =>
  predictionBudget.pipe(
    Effect.provide(
      Layer.merge(redisLayerStub(), Layer.succeedContext(createInMemoryAiQuotaContext())),
    ),
  ),
)
