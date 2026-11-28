import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Effect, Exit, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import {
  DEFAULT_DRAIN_DELAY_MS,
  DEFAULT_HARD_KILL_TIMEOUT_MS,
  DEFAULT_SSE_RETRY_MS,
  ShutdownController,
  runManagedLifecycle,
  type LifecycleStage,
  type ShutdownSignal,
  type SseCloseDirective,
} from './bootstrap.ts'
import { HealthRegistry } from './health.ts'

class MockDb extends Context.Service<MockDb, { readonly name: 'db' }>()('@verluma/test/MockDb') {}
class MockRedis extends Context.Service<MockRedis, { readonly name: 'redis' }>()(
  '@verluma/test/MockRedis',
) {}
class MockHttpServer extends Context.Service<MockHttpServer, { readonly name: 'http' }>()(
  '@verluma/test/MockHttpServer',
) {}

describe('bootstrap & runManagedLifecycle', () => {
  it.effect('严格执行 SIGTERM -> /readyz 503 + 5s 摘流 -> SSE close + Abort -> 拓扑逆序释放', () =>
    Effect.gen(function* () {
      const acquireOrder: string[] = []
      const releaseOrder: string[] = []
      const stages: LifecycleStage[] = []
      const sseDirectives: SseCloseDirective[] = []
      let hardKillScheduledMs: number | undefined
      let hardKillCancelled = false
      let forceExitCalled = false

      const dbLayer = Layer.effect(
        MockDb,
        Effect.gen(function* () {
          const health = yield* HealthRegistry
          yield* health.registerScoped({ name: 'postgres', check: Effect.void })
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              acquireOrder.push('db')
            }),
            () =>
              Effect.sync(() => {
                releaseOrder.push('db')
              }),
          )
          return MockDb.of({ name: 'db' })
        }),
      )

      const redisLayer = Layer.effect(
        MockRedis,
        Effect.gen(function* () {
          yield* MockDb
          const health = yield* HealthRegistry
          yield* health.registerScoped({ name: 'redis', check: Effect.void })
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              acquireOrder.push('redis')
            }),
            () =>
              Effect.sync(() => {
                releaseOrder.push('redis')
              }),
          )
          return MockRedis.of({ name: 'redis' })
        }),
      )

      const httpLayer = Layer.effect(
        MockHttpServer,
        Effect.gen(function* () {
          yield* MockDb
          yield* MockRedis
          const shutdown = yield* ShutdownController
          yield* shutdown.registerSseCloseScoped((directive) => {
            sseDirectives.push(directive)
          })
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              acquireOrder.push('http')
            }),
            () =>
              Effect.sync(() => {
                releaseOrder.push('http')
              }),
          )
          return MockHttpServer.of({ name: 'http' })
        }),
      )

      const serverLive = httpLayer.pipe(Layer.provide(redisLayer), Layer.provide(dbLayer))

      const shutdownSignal = yield* Deferred.make<ShutdownSignal>()
      const readyGate = yield* Deferred.make<Context.Context<HealthRegistry | ShutdownController>>()

      const lifecycleFiber = yield* Effect.forkChild(
        runManagedLifecycle(serverLive, shutdownSignal, {
          onStage: (stage) => {
            stages.push(stage)
          },
          onReady: (ctx) => Deferred.succeed(readyGate, ctx).pipe(Effect.asVoid),
          scheduleHardKill: (timeoutMs) => {
            hardKillScheduledMs = timeoutMs
            return {
              cancel: () => {
                hardKillCancelled = true
              },
            }
          },
          onForceExit: () => {
            forceExitCalled = true
          },
        }),
      )

      const runtimeCtx = yield* Deferred.await(readyGate)
      const health = Context.get(runtimeCtx, HealthRegistry)
      const shutdown = Context.get(runtimeCtx, ShutdownController)

      // 启动完成时：按依赖拓扑顺序构建且 /readyz = 200
      assert.deepStrictEqual(acquireOrder, ['db', 'redis', 'http'])
      assert.strictEqual((yield* health.readiness()).httpStatus, 200)
      assert.isFalse(shutdown.signal.aborted)

      // 发送 SIGTERM 进入摘流窗口
      yield* Deferred.succeed(shutdownSignal, 'SIGTERM')
      yield* TestClock.adjust(1_000)

      // 摘流窗口内：/readyz 已立即返回 503，但尚未提前中断 SSE 或释放资源
      const readinessDuringDrain = (yield* health.readiness()).httpStatus
      const signalAbortedDuringDrain = shutdown.signal.aborted
      assert.strictEqual(readinessDuringDrain, 503)
      assert.isFalse(signalAbortedDuringDrain)
      assert.strictEqual(sseDirectives.length, 0)
      assert.deepStrictEqual(releaseOrder, [])

      // 推进剩余 4s 摘流窗口，触发 SSE 关闭广播、AbortController 与拓扑逆序释放
      yield* TestClock.adjust(DEFAULT_DRAIN_DELAY_MS - 1_000)
      yield* Fiber.join(lifecycleFiber)
      const signalAbortedAfterDrain = shutdown.signal.aborted

      assert.isTrue(signalAbortedAfterDrain)
      assert.deepStrictEqual(sseDirectives, [
        {
          event: 'close',
          retryMs: DEFAULT_SSE_RETRY_MS,
          reason: 'SIGTERM',
        },
      ])
      assert.deepStrictEqual(releaseOrder, ['http', 'redis', 'db'])
      assert.strictEqual(hardKillScheduledMs, DEFAULT_HARD_KILL_TIMEOUT_MS)
      assert.isTrue(hardKillCancelled)
      assert.isFalse(forceExitCalled)
      assert.deepStrictEqual(stages, ['started', 'draining', 'sse_closed', 'releasing', 'stopped'])
    }),
  )

  it.effect('释放阶段卡死超过兜底时间时触发 hard-kill 强杀回调', () =>
    Effect.gen(function* () {
      const stages: LifecycleStage[] = []
      const releaseGate = yield* Deferred.make<void>()
      let scheduledCallback: (() => void) | undefined
      let exitCode: number | undefined

      const hangingLayer = Layer.effectDiscard(
        Effect.acquireRelease(Effect.void, () => Deferred.await(releaseGate)),
      )

      const shutdownSignal = yield* Deferred.make<ShutdownSignal>()
      const readyGate = yield* Deferred.make<void>()

      const fiber = yield* Effect.forkChild(
        runManagedLifecycle(hangingLayer, shutdownSignal, {
          drainDelayMs: 0,
          hardKillTimeoutMs: 15_000,
          onStage: (stage) => {
            stages.push(stage)
          },
          onReady: () => Deferred.succeed(readyGate, undefined).pipe(Effect.asVoid),
          scheduleHardKill: (_timeoutMs, onTimeout) => {
            scheduledCallback = onTimeout
            return {
              cancel: () => undefined,
            }
          },
          onForceExit: (code) => {
            exitCode = code
          },
        }),
      )

      yield* Deferred.await(readyGate)
      yield* Deferred.succeed(shutdownSignal, 'SIGTERM')
      yield* Effect.yieldNow

      assert.isDefined(scheduledCallback)
      scheduledCallback()
      assert.strictEqual(exitCode, 1)
      assert.isTrue(stages.includes('hard_killed'))

      // 解除阻塞让测试 Fiber 正常退出
      yield* Deferred.succeed(releaseGate, undefined)
      yield* Fiber.join(fiber)
    }),
  )

  it.effect('启动阶段子层构建失败时自动逆序清理已获取的底层资源', () =>
    Effect.gen(function* () {
      let dbReleased = false

      const dbLayer = Layer.effect(
        MockDb,
        Effect.acquireRelease(Effect.succeed(MockDb.of({ name: 'db' })), () =>
          Effect.sync(() => {
            dbReleased = true
          }),
        ),
      )

      const failingHttpLayer = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* MockDb
          return yield* Effect.fail('EADDRINUSE')
        }),
      )

      const brokenLive = failingHttpLayer.pipe(Layer.provide(dbLayer))
      const shutdownSignal = yield* Deferred.make<ShutdownSignal>()

      const exit = yield* Effect.exit(runManagedLifecycle(brokenLive, shutdownSignal))
      assert.isTrue(Exit.isFailure(exit))
      assert.isTrue(dbReleased)
    }),
  )

  it.effect('构建期收到 SIGTERM 时先启动强退计时，再等待资源清理', () =>
    Effect.gen(function* () {
      const enteredBuild = yield* Deferred.make<void>()
      const enteredRelease = yield* Deferred.make<void>()
      const releaseGate = yield* Deferred.make<void>()
      const shutdownSignal = yield* Deferred.make<ShutdownSignal>()
      let hardKill: (() => void) | undefined
      let exitCode: number | undefined
      let cancelled = false
      const events: LifecycleStage[] = []
      const layer = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(enteredRelease, undefined).pipe(
              Effect.andThen(Deferred.await(releaseGate)),
            ),
          )
          yield* Deferred.succeed(enteredBuild, undefined)
          yield* Effect.never
        }),
      )
      const fiber = yield* Effect.forkChild(
        runManagedLifecycle(layer, shutdownSignal, {
          onStage: (stage) => events.push(stage),
          scheduleHardKill: (_timeout, onTimeout) => {
            hardKill = onTimeout
            return {
              cancel: () => {
                cancelled = true
              },
            }
          },
          onForceExit: (code) => {
            exitCode = code
          },
        }),
      )
      yield* Deferred.await(enteredBuild)
      yield* Deferred.succeed(shutdownSignal, 'SIGTERM')
      yield* Deferred.await(enteredRelease)
      assert.isDefined(hardKill)
      assert.isFalse(cancelled)
      hardKill()
      assert.strictEqual(exitCode, 1)
      yield* Deferred.succeed(releaseGate, undefined)
      yield* Fiber.join(fiber)
      assert.isTrue(cancelled)
      assert.notInclude(events, 'started')
    }),
  )
})
