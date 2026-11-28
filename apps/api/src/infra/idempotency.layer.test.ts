import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { and, eq } from 'drizzle-orm'
import { Deferred, Effect, Exit, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll } from 'vitest'

import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { idempotencyKeys } from '@verluma/db/schema'

import { DbService } from './db.layer.ts'
import { IdempotencyService } from './idempotency.layer.ts'

describe('infra/idempotency.layer（in_flight 租约续占与 lease_token 严格 CAS 围栏回归）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('租约过期被请求 B 续占后，旧请求 A 的 2xx 成功写回被 lease_token 拒绝且不覆写 B', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const idem = yield* IdempotencyService

      const input = {
        scope: 'u-lease:POST:/orders',
        key: 'idem-key-success-race',
        payload: { sku: 'item-1', qty: 1 },
      }

      yield* Effect.gen(function* () {
        const startedA = yield* Deferred.make<void>()
        const releaseA = yield* Deferred.make<void>()
        const startedB = yield* Deferred.make<void>()
        const releaseB = yield* Deferred.make<void>()

        // 请求 A 抢占初始租约并卡住
        const fiberA = yield* Effect.forkChild(
          idem.execute(
            input,
            Effect.gen(function* () {
              yield* Deferred.succeed(startedA, undefined)
              yield* Deferred.await(releaseA)
              return { status: 201, body: { owner: 'request-A' } }
            }),
          ),
        )
        yield* Deferred.await(startedA)

        const [rowAfterA] = yield* db.use((d) =>
          d
            .select()
            .from(idempotencyKeys)
            .where(and(eq(idempotencyKeys.scope, input.scope), eq(idempotencyKeys.key, input.key))),
        )
        assert.strictEqual(rowAfterA?.status, 'in_flight')
        assert.isNotNull(rowAfterA?.leaseToken)
        const tokenA = rowAfterA!.leaseToken

        // 超过 2 分钟短租约，请求 B 续占同一条记录并签发新 lease_token
        yield* TestClock.adjust(121 * 1_000)
        const fiberB = yield* Effect.forkChild(
          idem.execute(
            input,
            Effect.gen(function* () {
              yield* Deferred.succeed(startedB, undefined)
              yield* Deferred.await(releaseB)
              return { status: 201, body: { owner: 'request-B' } }
            }),
          ),
        )
        yield* Deferred.await(startedB)

        const [rowAfterB] = yield* db.use((d) =>
          d
            .select()
            .from(idempotencyKeys)
            .where(and(eq(idempotencyKeys.scope, input.scope), eq(idempotencyKeys.key, input.key))),
        )
        assert.strictEqual(rowAfterB?.id, rowAfterA!.id)
        assert.strictEqual(rowAfterB?.status, 'in_flight')
        assert.isNotNull(rowAfterB?.leaseToken)
        assert.notStrictEqual(rowAfterB?.leaseToken, tokenA)
        const tokenB = rowAfterB!.leaseToken

        // 旧请求 A 迟到完成并尝试回写 201 -> lease_token 不匹配被拒，B 的 in_flight 状态完好
        yield* Deferred.succeed(releaseA, undefined)
        const outcomeA = yield* Fiber.join(fiberA)
        assert.deepStrictEqual(outcomeA, {
          replayed: false,
          response: { status: 201, body: { owner: 'request-A' } },
        })

        const [rowAfterStaleA] = yield* db.use((d) =>
          d.select().from(idempotencyKeys).where(eq(idempotencyKeys.id, rowAfterA!.id)),
        )
        assert.strictEqual(rowAfterStaleA?.status, 'in_flight')
        assert.strictEqual(rowAfterStaleA?.leaseToken, tokenB)
        assert.isNull(rowAfterStaleA?.responseBody)

        // 请求 B 正常完成并写入权威缓存响应
        yield* Deferred.succeed(releaseB, undefined)
        const outcomeB = yield* Fiber.join(fiberB)
        assert.deepStrictEqual(outcomeB, {
          replayed: false,
          response: { status: 201, body: { owner: 'request-B' } },
        })

        // 后续重放必须命中 B 的响应，绝不串读旧请求 A 的结果
        const replayed = yield* idem.execute(
          input,
          Effect.succeed({ status: 201, body: { owner: 'should-not-run' } }),
        )
        assert.isTrue(replayed.replayed)
        assert.deepStrictEqual(replayed.response.body, { owner: 'request-B' })
      }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
        ),
      ),
    ),
  )

  it.effect(
    '租约过期被请求 B 续占后，旧请求 A 的 5xx 失败态回写与异常清理均被 lease_token 拒绝',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const idem = yield* IdempotencyService

        yield* Effect.gen(function* () {
          // 场景 1：旧请求 A 返回 503，不得把新请求 B 的 in_flight 覆写为 failed
          const input5xx = {
            scope: 'u-lease:POST:/orders',
            key: 'idem-key-5xx-race',
            payload: { sku: 'item-5xx' },
          }
          const a1Started = yield* Deferred.make<void>()
          const a1Release = yield* Deferred.make<void>()
          const b1Started = yield* Deferred.make<void>()
          const b1Release = yield* Deferred.make<void>()

          const fiberA1 = yield* Effect.forkChild(
            idem.execute(
              input5xx,
              Effect.gen(function* () {
                yield* Deferred.succeed(a1Started, undefined)
                yield* Deferred.await(a1Release)
                return { status: 503, body: { error: 'stale-503' } }
              }),
            ),
          )
          yield* Deferred.await(a1Started)

          yield* TestClock.adjust(121 * 1_000)
          const fiberB1 = yield* Effect.forkChild(
            idem.execute(
              input5xx,
              Effect.gen(function* () {
                yield* Deferred.succeed(b1Started, undefined)
                yield* Deferred.await(b1Release)
                return { status: 200, body: { owner: 'B-survived-5xx' } }
              }),
            ),
          )
          yield* Deferred.await(b1Started)

          const [rowB1] = yield* db.use((d) =>
            d
              .select()
              .from(idempotencyKeys)
              .where(
                and(
                  eq(idempotencyKeys.scope, input5xx.scope),
                  eq(idempotencyKeys.key, input5xx.key),
                ),
              ),
          )
          const tokenB1 = rowB1!.leaseToken

          yield* Deferred.succeed(a1Release, undefined)
          const resA1 = yield* Fiber.join(fiberA1)
          assert.strictEqual(resA1.response.status, 503)

          const [rowAfterA1] = yield* db.use((d) =>
            d.select().from(idempotencyKeys).where(eq(idempotencyKeys.id, rowB1!.id)),
          )
          assert.strictEqual(rowAfterA1?.status, 'in_flight')
          assert.strictEqual(rowAfterA1?.leaseToken, tokenB1)

          yield* Deferred.succeed(b1Release, undefined)
          yield* Fiber.join(fiberB1)

          const [rowFinalB1] = yield* db.use((d) =>
            d.select().from(idempotencyKeys).where(eq(idempotencyKeys.id, rowB1!.id)),
          )
          assert.strictEqual(rowFinalB1?.status, 'succeeded')
          assert.deepStrictEqual(rowFinalB1?.responseBody, { owner: 'B-survived-5xx' })

          // 场景 2：旧请求 A 抛错/中断失败清理，不得把新请求 B 的 in_flight 覆写为 failed
          const inputErr = {
            scope: 'u-lease:POST:/orders',
            key: 'idem-key-error-race',
            payload: { sku: 'item-err' },
          }
          const a2Started = yield* Deferred.make<void>()
          const a2Release = yield* Deferred.make<void>()
          const b2Started = yield* Deferred.make<void>()
          const b2Release = yield* Deferred.make<void>()

          const fiberA2 = yield* Effect.forkChild(
            idem.execute(
              inputErr,
              Effect.gen(function* () {
                yield* Deferred.succeed(a2Started, undefined)
                yield* Deferred.await(a2Release)
                return yield* Effect.fail('STALE_A_ERROR')
              }),
            ),
          )
          yield* Deferred.await(a2Started)

          yield* TestClock.adjust(121 * 1_000)
          const fiberB2 = yield* Effect.forkChild(
            idem.execute(
              inputErr,
              Effect.gen(function* () {
                yield* Deferred.succeed(b2Started, undefined)
                yield* Deferred.await(b2Release)
                return { status: 200, body: { owner: 'B-survived-error' } }
              }),
            ),
          )
          yield* Deferred.await(b2Started)

          const [rowB2] = yield* db.use((d) =>
            d
              .select()
              .from(idempotencyKeys)
              .where(
                and(
                  eq(idempotencyKeys.scope, inputErr.scope),
                  eq(idempotencyKeys.key, inputErr.key),
                ),
              ),
          )
          const tokenB2 = rowB2!.leaseToken

          yield* Deferred.succeed(a2Release, undefined)
          const exitA2 = yield* Fiber.await(fiberA2)
          assert.isTrue(Exit.isFailure(exitA2))

          const [rowAfterA2] = yield* db.use((d) =>
            d.select().from(idempotencyKeys).where(eq(idempotencyKeys.id, rowB2!.id)),
          )
          assert.strictEqual(rowAfterA2?.status, 'in_flight')
          assert.strictEqual(rowAfterA2?.leaseToken, tokenB2)

          yield* Deferred.succeed(b2Release, undefined)
          yield* Fiber.join(fiberB2)

          const [rowFinalB2] = yield* db.use((d) =>
            d.select().from(idempotencyKeys).where(eq(idempotencyKeys.id, rowB2!.id)),
          )
          assert.strictEqual(rowFinalB2?.status, 'succeeded')
          assert.deepStrictEqual(rowFinalB2?.responseBody, { owner: 'B-survived-error' })
        }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            harness.dbLayer,
            IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        ),
      ),
  )
})

// PGlite 的单连接会串行化整笔事务；此交错需要旧请求从第二条连接提交。
const postgresUrl = process.env['VERLUMA_TEST_POSTGRES_URL']
describe.skipIf(!postgresUrl)('PostgreSQL 多连接租约续占', () => {
  it.effect('读到过期租约后旧请求先提交成功，续占者重读并重放', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const input = { scope: '租约交错回归', key: randomUUID(), payload: {} }
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const idem = yield* IdempotencyService
      const owner = yield* Effect.forkChild(
        idem.execute(
          input,
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return { status: 201, body: '首次响应' }
          }),
        ),
      )
      yield* Deferred.await(started)
      yield* TestClock.adjust(121_000)
      let firstRead = true
      const contenderDb = DbService.of({
        ...db,
        use: (query) =>
          db.use(query).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (!firstRead) {
                  return
                }
                firstRead = false
                yield* Deferred.succeed(release, undefined)
                yield* Fiber.join(owner)
              }),
            ),
          ),
      })
      const outcome = yield* Effect.gen(function* () {
        const contender = yield* IdempotencyService
        return yield* contender.execute(input, Effect.die('成功记录必须重放'))
      }).pipe(
        Effect.provide(
          Layer.fresh(IdempotencyService.layer).pipe(
            Layer.provide(Layer.succeed(DbService, contenderDb)),
          ),
        ),
      )
      assert.deepStrictEqual(outcome, {
        replayed: true,
        response: { status: 201, body: '首次响应' },
      })
      yield* db.use((d) =>
        d
          .delete(idempotencyKeys)
          .where(and(eq(idempotencyKeys.scope, input.scope), eq(idempotencyKeys.key, input.key))),
      )
    }).pipe(
      Effect.provide(
        Layer.provideMerge(IdempotencyService.layer, DbService.layerPostgres(postgresUrl!)),
      ),
    ),
  )
})
