import { assert, describe, it } from '@effect/vitest'
import { Context, Deferred, Effect, Exit, Layer, ManagedRuntime } from 'effect'

import { createHatchetStub } from '#testing/stubs/index'
import { HealthRegistry, WideEventSink, type ShutdownSignal } from '@verluma/runtime'

import { parseEnv } from './infra/env.ts'
import { HATCHET_WORKER_HEALTH_PROBE_NAME, HatchetService } from './infra/hatchet.layer.ts'
import { createWorkerExitCoordinator } from './runtime.ts'
import { bootstrapWorker, type WorkerLayerOptions, type WorkerRuntimeServices } from './worker.ts'

const testEnv = parseEnv({
  NODE_ENV: 'test',
  APP_ROLE: 'worker',
  APP_PORT: '3000',
  APP_HOST: '127.0.0.1',
  APP_TRUST_PROXY: 'loopback',
  APP_PUBLIC_URL: 'http://localhost:3000',
  ADMIN_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgres://verluma_app:dev@localhost:5432/verluma',
  DATABASE_MIGRATE_URL: 'postgres://postgres:dev@localhost:5432/verluma',
  REDIS_URL: 'redis://localhost:6379/0',
  BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
  BETTER_AUTH_URL: 'http://localhost:3000',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'verluma-private',
  S3_ACCESS_KEY_ID: 'minioadmin',
  S3_SECRET_ACCESS_KEY: 'minioadmin',
  S3_FORCE_PATH_STYLE: 'true',
  CAPTCHA_PROVIDER: 'stub',
  HATCHET_PROVIDER: 'stub',
  HATCHET_CLIENT_TOKEN: '',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  OTEL_SERVICE_NAME: 'verluma-api',
  LOG_LEVEL: 'info',
})

function makeStubRuntimeHarness() {
  const stubHatchet = createHatchetStub()
  let runtimeDisposed = false

  const acquireRuntime: NonNullable<WorkerLayerOptions<WorkerRuntimeServices>['acquireRuntime']> = (
    _env,
    options,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const healthLayer = options?.health
          ? Layer.succeed(HealthRegistry, options.health)
          : HealthRegistry.layer
        const baseLayer = Layer.mergeAll(
          healthLayer,
          stubHatchet.layer,
          Layer.succeed(
            WideEventSink,
            WideEventSink.of({
              emit: () => Effect.void,
            }),
          ),
        )
        return ManagedRuntime.make(baseLayer)
      }),
      (rt) =>
        Effect.gen(function* () {
          runtimeDisposed = true
          yield* Effect.tryPromise(() => rt.dispose()).pipe(Effect.ignore)
        }),
    )

  const startWorker: NonNullable<WorkerLayerOptions<WorkerRuntimeServices>['startWorker']> = (
    params,
  ) =>
    Effect.gen(function* () {
      const services = yield* params.runtime.contextEffect
      const hatchet = Context.get(services, HatchetService)
      const health = params.health ?? Context.get(services, HealthRegistry)
      yield* hatchet.startWorker({
        workerName: params.workerName ?? `${params.env.OTEL_SERVICE_NAME}-worker`,
        tasks: [],
        runtime: params.runtime,
        wideEventSink: params.wideEventSink,
        health,
        ...(params.onUnexpectedExit !== undefined
          ? { onUnexpectedExit: params.onUnexpectedExit }
          : {}),
      })
    })

  return {
    stubHatchet,
    acquireRuntime,
    startWorker,
    isDisposed: () => runtimeDisposed,
  }
}

describe('worker（独立 Hatchet Worker 异常退出非零退出码与优雅停机回归）', () => {
  it('共享协调器仅用首个故障唤醒停机并保留故障上下文', () => {
    const received: Error[] = []
    const coordinator = createWorkerExitCoordinator(({ error }) => received.push(error))
    const first = { workerName: 'worker', reason: 'error' as const, error: new Error('首个故障') }
    coordinator.onUnexpectedExit(first)
    coordinator.onUnexpectedExit({ ...first, error: new Error('重复通知') })
    assert.deepStrictEqual(received, [first.error])
    assert.strictEqual(coordinator.getFailure(), first)
  })

  it('worker.start() 运行期发生不可恢复异常时，立即唤醒停机、释放资源并以非零退出码 1 退出', async () => {
    const harness = makeStubRuntimeHarness()
    const errorLines: string[] = []
    const exitCodes: number[] = []
    let probeStatusBeforeCrash: string | undefined
    let probeStatusAfterCrash: string | undefined

    const exitCode = await bootstrapWorker({
      drainDelayMs: 0,
      writeError: (line) => errorLines.push(line),
      setExitCode: (code) => exitCodes.push(code),
      worker: {
        env: testEnv,
        acquireRuntime: harness.acquireRuntime,
        startWorker: harness.startWorker,
        writeStdout: () => undefined,
      },
      onReady: (ctx) =>
        Effect.gen(function* () {
          const health = Context.get(ctx, HealthRegistry)
          const readyReport = yield* health.readiness()
          probeStatusBeforeCrash = readyReport.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status

          // 模拟 Worker 长连异常崩断 -> 探针立刻降级且自动唤醒停机流程
          harness.stubHatchet.controller.simulateUnexpectedExit(
            new Error('Hatchet gRPC channel unrecoverable'),
          )
          const degradedReport = yield* health.readiness()
          probeStatusAfterCrash = degradedReport.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status
        }),
    })

    assert.strictEqual(probeStatusBeforeCrash, 'ok')
    assert.strictEqual(probeStatusAfterCrash, 'fail')
    assert.strictEqual(exitCode, 1)
    assert.deepStrictEqual(exitCodes, [1])
    assert.isTrue(harness.isDisposed())
    assert.isTrue(errorLines.some((line) => line.includes('Hatchet gRPC channel unrecoverable')))
  })

  it('正常 SIGTERM 主动停机时，优雅释放资源并以 0 退出码结束，绝不误判为异常退出', async () => {
    const harness = makeStubRuntimeHarness()
    const shutdownSignal = Deferred.makeUnsafe<ShutdownSignal>()
    const errorLines: string[] = []
    const exitCodes: number[] = []

    const exitCode = await bootstrapWorker({
      drainDelayMs: 0,
      shutdownSignal,
      writeError: (line) => errorLines.push(line),
      setExitCode: (code) => exitCodes.push(code),
      worker: {
        env: testEnv,
        acquireRuntime: harness.acquireRuntime,
        startWorker: harness.startWorker,
        writeStdout: () => undefined,
      },
      onReady: (ctx) =>
        Effect.gen(function* () {
          const health = Context.get(ctx, HealthRegistry)
          const report = yield* health.readiness()
          assert.strictEqual(report.status, 'ok')
          assert.strictEqual(report.checks[HATCHET_WORKER_HEALTH_PROBE_NAME]?.status, 'ok')
          // 模拟外部编排平台发送正常 SIGTERM
          Deferred.doneUnsafe(shutdownSignal, Exit.succeed('SIGTERM'))
        }),
    })

    assert.strictEqual(exitCode, 0)
    assert.deepStrictEqual(exitCodes, [])
    assert.deepStrictEqual(errorLines, [])
    assert.isTrue(harness.isDisposed())
  })
})
