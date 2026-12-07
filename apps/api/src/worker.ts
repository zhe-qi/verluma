import process from 'node:process'

import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  type ManagedRuntime,
  type Scope,
} from 'effect'
import { z } from 'zod'

import {
  HealthRegistry,
  WideEventSink,
  runManagedLifecycle,
  type BootstrapOptions,
  type HealthRegistryShape,
  type RuntimeServices,
  type ShutdownSignal,
  type WideEventSinkShape,
} from '@verluma/runtime'

import { type CoreAppLayerOptions, type CoreAppServices } from './composition/layers.ts'
import { parseEnv, type AppEnv } from './infra/env.ts'
import { type HatchetService, type HatchetWorkerExitInfo } from './infra/hatchet.layer.ts'
import { acquireCoreAppRuntime, createWorkerExitCoordinator, startAppWorker } from './runtime.ts'

// Zod 全局校验错误默认输出中文，与 HTTP 入口保持一致。
z.config(z.locales.zhCN())

export type WorkerRuntimeServices = HatchetService | HealthRegistry | WideEventSink

export interface WorkerLayerOptions<R = CoreAppServices> {
  readonly env?: AppEnv
  readonly acquireRuntime?: (
    env: AppEnv,
    options?: CoreAppLayerOptions,
  ) => Effect.Effect<
    ManagedRuntime.ManagedRuntime<R | WorkerRuntimeServices, Error>,
    Error,
    Scope.Scope
  >
  readonly startWorker?: (params: {
    readonly env: AppEnv
    readonly runtime: ManagedRuntime.ManagedRuntime<R | WorkerRuntimeServices, Error>
    readonly wideEventSink: WideEventSinkShape
    readonly workerName?: string
    readonly health?: HealthRegistryShape
    readonly onUnexpectedExit?: (info: HatchetWorkerExitInfo) => void
  }) => Effect.Effect<void, Error, Scope.Scope>
  readonly onUnexpectedExit?: (info: HatchetWorkerExitInfo) => void
  readonly writeStdout?: (line: string) => void
}

/**
 * 独立 Hatchet Worker 运行时 Layer（生产 `APP_ROLE=worker` 独立扩缩容）：
 * 与 `server.ts` 共用同一份 `CoreAppLayer`，由 `runManagedLifecycle` 负责 `SIGTERM` 拓扑逆序优雅停机，
 * 并将非主动停机导致的 Worker 循环异常桥接到停机退出路径，避免进程沦为假活僵尸。
 */
export function buildWorkerLayer<R = CoreAppServices>(
  options?: WorkerLayerOptions<R>,
): Layer.Layer<never, Error, RuntimeServices> {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const env =
        options?.env ??
        (yield* Effect.try({
          try: () => parseEnv(),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }))
      const health = yield* HealthRegistry
      const writeStdout =
        options?.writeStdout ??
        ((line: string) => {
          process.stdout.write(line)
        })

      const onUnexpectedExit =
        options?.onUnexpectedExit ??
        ((info: HatchetWorkerExitInfo) => {
          process.stderr.write(
            `✗ Hatchet Worker(${info.workerName}) 异常终止（${info.reason}）：${info.error.message}\n`,
          )
          process.exitCode = 1
          process.emit('SIGTERM', 'SIGTERM')
        })

      if (options?.acquireRuntime) {
        const runtime = yield* options.acquireRuntime(env, { health })
        const services = yield* runtime.contextEffect
        const wideEventSink = Context.get(services, WideEventSink)
        if (!options.startWorker) {
          return yield* Effect.fail(new Error('自定义 acquireRuntime 时必须同时提供 startWorker'))
        }
        yield* options.startWorker({
          env,
          runtime,
          wideEventSink,
          health,
          workerName: `${env.OTEL_SERVICE_NAME}-worker`,
          onUnexpectedExit,
        })
      } else {
        const runtime = yield* acquireCoreAppRuntime(env, { health })
        const services = yield* runtime.contextEffect
        const wideEventSink = Context.get(services, WideEventSink)
        yield* startAppWorker({
          env,
          runtime,
          wideEventSink,
          health,
          workerName: `${env.OTEL_SERVICE_NAME}-worker`,
          onUnexpectedExit,
        })
      }

      yield* Effect.sync(() => {
        writeStdout(
          `\n✓ Verluma Worker 已启动 | env=${env.NODE_ENV} | role=worker | hatchet=${env.HATCHET_PROVIDER}\n\n`,
        )
      })
    }),
  )
}

export interface BootstrapWorkerOptions<R = CoreAppServices> extends BootstrapOptions {
  readonly worker?: Omit<WorkerLayerOptions<R>, 'onUnexpectedExit'>
  /** 供单测注入的停机信号 Deferred；生产态默认由内部创建并监听 SIGTERM/SIGINT */
  readonly shutdownSignal?: Deferred.Deferred<ShutdownSignal>
  /** 供单测捕获进程退出码；生产态默认写入 `process.exitCode` */
  readonly setExitCode?: (code: number) => void
  /** 层构建完毕后回调（供单测在 Worker 启动后触发断言或模拟故障） */
  readonly onReady?: (context: Context.Context<RuntimeServices>) => Effect.Effect<void>
}

/**
 * 独立 Worker 进程启动与生命周期协调入口：
 * - 监听 `SIGTERM` / `SIGINT` 正常优雅停机（退出码 0）；
 * - 当 `worker.start()` 因不可恢复错误或意外结束退出时，主动唤醒停机路径释放资源并以非零退出码（1）退出，
 *   让编排平台（K8s / systemd / Docker）立即感知并拉起新副本。
 */
export function bootstrapWorkerEffect<R = CoreAppServices>(
  options?: BootstrapWorkerOptions<R>,
): Effect.Effect<number> {
  return Effect.scoped(
    Effect.gen(function* () {
      const shutdownSignal = options?.shutdownSignal ?? Deferred.makeUnsafe<ShutdownSignal>()
      const writeError =
        options?.writeError ??
        ((line: string) => {
          process.stderr.write(`${line}\n`)
        })
      const setExitCode =
        options?.setExitCode ??
        ((code: number) => {
          process.exitCode = code
        })

      const coordinator = createWorkerExitCoordinator(() => {
        Deferred.doneUnsafe(shutdownSignal, Exit.succeed('MANUAL'))
      })

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const onSigterm = () => {
            Deferred.doneUnsafe(shutdownSignal, Exit.succeed('SIGTERM'))
          }
          const onSigint = () => {
            Deferred.doneUnsafe(shutdownSignal, Exit.succeed('SIGINT'))
          }
          process.on('SIGTERM', onSigterm)
          process.on('SIGINT', onSigint)
          return { onSigterm, onSigint }
        }),
        ({ onSigterm, onSigint }) =>
          Effect.sync(() => {
            process.off('SIGTERM', onSigterm)
            process.off('SIGINT', onSigint)
          }),
      )

      const workerLayer = buildWorkerLayer({
        ...options?.worker,
        onUnexpectedExit: coordinator.onUnexpectedExit,
      })

      const exit = yield* Effect.exit(
        runManagedLifecycle(workerLayer, shutdownSignal, {
          ...(options?.drainDelayMs !== undefined ? { drainDelayMs: options.drainDelayMs } : {}),
          ...(options?.hardKillTimeoutMs !== undefined
            ? { hardKillTimeoutMs: options.hardKillTimeoutMs }
            : {}),
          ...(options?.scheduleHardKill !== undefined
            ? { scheduleHardKill: options.scheduleHardKill }
            : {}),
          ...(options?.onForceExit !== undefined ? { onForceExit: options.onForceExit } : {}),
          ...(options?.onStage !== undefined ? { onStage: options.onStage } : {}),
          ...(options?.onReady !== undefined ? { onReady: options.onReady } : {}),
        }),
      )

      if (Exit.isFailure(exit)) {
        writeError(`✗ Verluma Worker 启动或运行失败：\n${Cause.pretty(exit.cause)}`)
        setExitCode(1)
        return 1
      }

      const failed = coordinator.getFailure()
      if (failed) {
        writeError(
          `✗ Hatchet Worker(${failed.workerName}) 非预期终止（${failed.reason}）：${failed.error.message}`,
        )
        setExitCode(1)
        return 1
      }

      return 0
    }),
  )
}

export function bootstrapWorker<R = CoreAppServices>(
  options?: BootstrapWorkerOptions<R>,
): Promise<number> {
  return Effect.runPromise(bootstrapWorkerEffect(options))
}

const main = bootstrapWorkerEffect().pipe(Effect.when(Effect.sync(() => import.meta.main)))

void Effect.runPromise(main)
