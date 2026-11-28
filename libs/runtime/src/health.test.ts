import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Fiber, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { HealthRegistry } from './health.ts'

describe('HealthRegistry', () => {
  it.effect('/healthz 存活探针绝不调用已注册的外部探针，并受 TestClock 确定性驱动', () =>
    Effect.gen(function* () {
      const health = yield* HealthRegistry
      let probeCalls = 0

      yield* health.register({
        name: 'postgres',
        check: Effect.sync(() => {
          probeCalls += 1
        }).pipe(Effect.andThen(Effect.fail('db down'))),
      })

      yield* TestClock.adjust(1_250)
      const live = yield* health.liveness

      assert.strictEqual(live.status, 'ok')
      assert.strictEqual(live.uptimeMs, 1_250)
      assert.strictEqual(probeCalls, 0)
    }).pipe(Effect.provide(HealthRegistry.layer)),
  )

  it.effect('registerScoped 在 Scope 存活期间注册，Scope 关闭后自动反注册', () =>
    Effect.gen(function* () {
      const health = yield* HealthRegistry
      const scope = yield* Scope.make('sequential')

      yield* health
        .registerScoped({
          name: 'redis',
          check: Effect.void,
        })
        .pipe(Scope.provide(scope))

      const beforeClose = yield* health.readiness()
      assert.strictEqual(beforeClose.httpStatus, 200)
      assert.strictEqual(beforeClose.checks.redis?.status, 'ok')

      yield* Scope.close(scope, Exit.void)

      const afterClose = yield* health.readiness()
      assert.strictEqual(afterClose.httpStatus, 200)
      assert.strictEqual(afterClose.checks.redis, undefined)
    }).pipe(Effect.provide(HealthRegistry.layer)),
  )

  it.effect('/readyz 正常返回 200，任一探针失败或超时返回 503 degraded', () =>
    Effect.gen(function* () {
      const health = yield* HealthRegistry

      yield* health.register({
        name: 'postgres',
        check: Effect.void,
      })
      yield* health.register({
        name: 'redis',
        check: Effect.fail('ECONNREFUSED'),
      })
      yield* health.register({
        name: 'slow-upstream',
        timeoutMs: 500,
        check: Effect.sleep(5_000),
      })

      const fiber = yield* Effect.forkChild(health.readiness({ concurrency: 3 }))
      yield* TestClock.adjust(500)
      const report = yield* Fiber.join(fiber)

      assert.strictEqual(report.status, 'degraded')
      assert.strictEqual(report.httpStatus, 503)
      assert.strictEqual(report.checks.postgres?.status, 'ok')
      assert.strictEqual(report.checks.redis?.status, 'fail')
      assert.strictEqual(report.checks['slow-upstream']?.status, 'timeout')
    }).pipe(Effect.provide(HealthRegistry.layer)),
  )

  it.effect('markDraining 后 /readyz 立即返回 503 draining 且跳过所有外部探针', () =>
    Effect.gen(function* () {
      const health = yield* HealthRegistry
      let probeCalls = 0

      yield* health.register({
        name: 'postgres',
        check: Effect.sync(() => {
          probeCalls += 1
        }),
      })

      yield* health.markDraining
      assert.isTrue(yield* health.isDraining)

      const report = yield* health.readiness()
      assert.strictEqual(report.status, 'draining')
      assert.strictEqual(report.httpStatus, 503)
      assert.deepStrictEqual(report.checks, {})
      assert.strictEqual(probeCalls, 0)
    }).pipe(Effect.provide(HealthRegistry.layer)),
  )
})
