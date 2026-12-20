import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import { Hatchet } from '@hatchet-dev/typescript-sdk'
import { type BaseWorkflowDeclaration, type JsonObject } from '@hatchet-dev/typescript-sdk/v1'
import { Context, Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect'

import { HealthRegistry, WideEventSink, type WideEventPayload } from '@verluma/runtime'

import {
  HATCHET_WORKER_HEALTH_PROBE_NAME,
  HatchetService,
  adaptHatchetClient,
  type HatchetLiveClientLike,
  type HatchetLiveWorkerLike,
  type HatchetWorkerExitInfo,
} from './hatchet.layer.ts'

interface FakeLiveWorkerHarness {
  readonly createClient: () => HatchetLiveClientLike
  readonly rejectStart: (error: Error) => void
  readonly resolveStart: () => void
  readonly markListenerReady: () => void
  readonly getStopCount: () => number
  readonly getRegisteredCount: () => number
  readonly hasStarted: () => boolean
}

function createFakeLiveWorkerHarness(options?: {
  readonly resolveStartOnStop?: boolean
  readonly rejectStartOnStop?: Error
  readonly listenerInitiallyReady?: boolean
}): FakeLiveWorkerHarness {
  let resolveStartFn!: () => void
  let rejectStartFn!: (error: Error) => void
  const startPromise = new Promise<void>((resolve, reject) => {
    resolveStartFn = resolve
    rejectStartFn = reject
  })

  let stopCount = 0
  let registeredCount = 0
  let listenerReady = options?.listenerInitiallyReady ?? true
  let started = false

  const worker: HatchetLiveWorkerLike = {
    registerWorkflows: async (workflows: BaseWorkflowDeclaration<JsonObject, JsonObject>[]) => {
      registeredCount = workflows.length
    },
    start: () => {
      started = true
      return startPromise
    },
    isListenerReady: async () => listenerReady,
    stop: async () => {
      stopCount += 1
      if (options?.rejectStartOnStop) {
        rejectStartFn(options.rejectStartOnStop)
      } else if (options?.resolveStartOnStop) {
        resolveStartFn()
      }
    },
  }

  const client: HatchetLiveClientLike = {
    runNoWait: async () => ({ workflowRunId: 'unused' }),
    task: () => {
      throw new Error('task registration not used in worker lifecycle test')
    },
    worker: async () => worker,
  }

  return {
    createClient: () => client,
    rejectStart: (error) => rejectStartFn(error),
    resolveStart: () => resolveStartFn(),
    markListenerReady: () => {
      listenerReady = true
    },
    getStopCount: () => stopCount,
    getRegisteredCount: () => registeredCount,
    hasStarted: () => started,
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error(`等待条件成立超时（>${timeoutMs}ms）`)
    }
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('infra/hatchet.layer（Live Worker 健康探针、异常退出桥接与主动停机隔离）', () => {
  it('worker.start() 运行期间健康探针为 ok；异常 reject 后探针降级、记录宽事件并回调 onUnexpectedExit', async () => {
    const fake = createFakeLiveWorkerHarness({ listenerInitiallyReady: false })
    const emitted: WideEventPayload[] = []
    const unexpectedExits: HatchetWorkerExitInfo[] = []
    const wideEventSink = WideEventSink.of({
      emit: (event) =>
        Effect.sync(() => {
          emitted.push(event)
        }),
    })

    const appScope = Scope.makeUnsafe('sequential')
    const emptyRuntime = ManagedRuntime.make(Layer.empty)

    try {
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          Layer.mergeAll(
            HealthRegistry.layer,
            HatchetService.layerLive({
              token: 'test-hatchet-token',
              createClient: () => fake.createClient(),
            }),
          ),
          appScope,
        ),
      )
      const health = Context.get(ctx, HealthRegistry)
      const hatchet = Context.get(ctx, HatchetService)

      const starting = Effect.runPromise(
        Scope.provide(
          hatchet.startWorker({
            workerName: 'verluma-worker-crash',
            tasks: [],
            runtime: emptyRuntime,
            wideEventSink,
            health,
            onUnexpectedExit: (info) => {
              unexpectedExits.push(info)
            },
          }),
          appScope,
        ),
      )

      await waitUntil(fake.hasStarted)
      const startingReport = await Effect.runPromise(health.readiness())
      assert.strictEqual(startingReport.httpStatus, 503)
      assert.strictEqual(startingReport.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status, 'fail')
      fake.markListenerReady()
      await starting

      // 1. 启动成功后，健康探针必须为 ok
      const healthyReport = await Effect.runPromise(health.readiness())
      assert.strictEqual(healthyReport.status, 'ok')
      assert.strictEqual(healthyReport.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status, 'ok')

      // 2. 模拟底层 gRPC 长连不可恢复异常
      fake.rejectStart(new Error('gRPC stream disconnected permanently'))
      await waitUntil(() => unexpectedExits.length === 1)

      assert.strictEqual(unexpectedExits[0]?.workerName, 'verluma-worker-crash')
      assert.strictEqual(unexpectedExits[0]?.reason, 'error')
      assert.include(
        unexpectedExits[0]?.error.message ?? '',
        'gRPC stream disconnected permanently',
      )

      // 探针立即变为 fail（503 degraded）
      const failedReport = await Effect.runPromise(health.readiness())
      assert.strictEqual(failedReport.status, 'degraded')
      assert.strictEqual(failedReport.httpStatus, 503)
      assert.strictEqual(failedReport.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status, 'fail')

      // 宽事件记录 HatchetWorkerLoopError
      assert.isTrue(
        emitted.some(
          (event) =>
            event.kind === 'job' &&
            event.jobName === 'verluma-worker-crash' &&
            event.errorTag === 'HatchetWorkerLoopError',
        ),
      )
    } finally {
      await Effect.runPromise(Scope.close(appScope, Exit.void))
      await emptyRuntime.dispose()
    }
  })

  it('worker.start() 未调用 stop() 却提前 resolve 时，判定为 unexpected_exit 并降级探针', async () => {
    const fake = createFakeLiveWorkerHarness()
    const emitted: WideEventPayload[] = []
    const unexpectedExits: HatchetWorkerExitInfo[] = []
    const wideEventSink = WideEventSink.of({
      emit: (event) =>
        Effect.sync(() => {
          emitted.push(event)
        }),
    })

    const appScope = Scope.makeUnsafe('sequential')
    const emptyRuntime = ManagedRuntime.make(Layer.empty)

    try {
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          Layer.mergeAll(
            HealthRegistry.layer,
            HatchetService.layerLive({
              token: 'test-hatchet-token',
              createClient: () => fake.createClient(),
            }),
          ),
          appScope,
        ),
      )
      const health = Context.get(ctx, HealthRegistry)
      const hatchet = Context.get(ctx, HatchetService)

      await Effect.runPromise(
        Scope.provide(
          hatchet.startWorker({
            workerName: 'verluma-worker-early-resolve',
            tasks: [],
            runtime: emptyRuntime,
            wideEventSink,
            health,
            onUnexpectedExit: (info) => {
              unexpectedExits.push(info)
            },
          }),
          appScope,
        ),
      )

      fake.resolveStart()
      await waitUntil(() => unexpectedExits.length === 1)

      assert.strictEqual(unexpectedExits[0]?.reason, 'unexpected_exit')
      const degradedReport = await Effect.runPromise(health.readiness())
      assert.strictEqual(degradedReport.status, 'degraded')
      assert.strictEqual(degradedReport.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status, 'fail')
      assert.isTrue(emitted.some((event) => event.errorTag === 'HatchetWorkerUnexpectedExit'))
    } finally {
      await Effect.runPromise(Scope.close(appScope, Exit.void))
      await emptyRuntime.dispose()
    }
  })

  it('主动关闭 Scope 触发 worker.stop() 时，即使 start() 随之 resolve/reject 也绝不误判为异常退出', async () => {
    const fake = createFakeLiveWorkerHarness({
      rejectStartOnStop: new Error('worker stopped by shutdown'),
    })
    const unexpectedExits: HatchetWorkerExitInfo[] = []
    const wideEventSink = WideEventSink.of({
      emit: () => Effect.void,
    })

    const appScope = Scope.makeUnsafe('sequential')
    const emptyRuntime = ManagedRuntime.make(Layer.empty)

    try {
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          Layer.mergeAll(
            HealthRegistry.layer,
            HatchetService.layerLive({
              token: 'test-hatchet-token',
              createClient: () => fake.createClient(),
            }),
          ),
          appScope,
        ),
      )
      const health = Context.get(ctx, HealthRegistry)
      const hatchet = Context.get(ctx, HatchetService)

      await Effect.runPromise(
        Scope.provide(
          hatchet.startWorker({
            workerName: 'verluma-worker-graceful',
            tasks: [],
            runtime: emptyRuntime,
            wideEventSink,
            health,
            onUnexpectedExit: (info) => {
              unexpectedExits.push(info)
            },
          }),
          appScope,
        ),
      )

      assert.strictEqual((await Effect.runPromise(health.readiness())).status, 'ok')

      // 主动关闭 Scope（等价于 SIGTERM 优雅停机）
      await Effect.runPromise(Scope.close(appScope, Exit.void))
      await new Promise((resolve) => setTimeout(resolve, 30))

      assert.strictEqual(fake.getStopCount(), 1)
      assert.strictEqual(unexpectedExits.length, 0)

      // Scope 释放后探针已自动注销
      const afterClose = await Effect.runPromise(health.readiness())
      assert.isUndefined(afterClose.checks[HATCHET_WORKER_HEALTH_PROBE_NAME])
    } finally {
      await emptyRuntime.dispose()
    }
  })
})

it('真实 SDK 注册 Worker 不增加停机监听，已有处理器保持原样', async () => {
  const claims = Buffer.from(JSON.stringify({ sub: 'test' })).toString('base64url')
  const client = adaptHatchetClient(
    Hatchet.init({
      token: `test.${claims}.test`,
      host_port: '127.0.0.1:1',
      api_url: 'http://127.0.0.1:1',
      tls_config: { tls_strategy: 'none' },
    }),
  )
  const term = process.rawListeners('SIGTERM')
  const interrupt = process.rawListeners('SIGINT')
  const worker = await client.worker('test', { slots: 1, handleKill: false })
  try {
    assert.deepEqual(process.rawListeners('SIGTERM'), term)
    assert.deepEqual(process.rawListeners('SIGINT'), interrupt)
  } finally {
    await worker.stop()
  }
})
