import process from 'node:process'

import { Cause, Context, Effect, ManagedRuntime } from 'effect'

import { HealthRegistry, type HealthRegistryShape, type WideEventSinkShape } from '@verluma/runtime'

import {
  buildCoreAppLayer,
  type CoreAppServices,
  type CoreAppLayerOptions,
} from './composition/layers.ts'
import { createAppHatchetTasks } from './composition/tasks.ts'
import type { AppEnv } from './infra/env.ts'
import { HatchetService, type HatchetWorkerExitInfo } from './infra/hatchet.layer.ts'
import { WebhookService } from './infra/webhook.layer.ts'

/** 在当前 `Scope` 中创建共享 `ManagedRuntime<CoreAppServices, Error>`，退出时自动释放所有连接池 */
export function acquireCoreAppRuntime(env: AppEnv, options?: CoreAppLayerOptions) {
  return Effect.acquireRelease(
    Effect.sync(() => ManagedRuntime.make(buildCoreAppLayer(env, options))),
    (rt) =>
      rt.disposeEffect.pipe(
        // 顶层会用 Cause.pretty 输出完整原因。保留失败与中断，避免驱动异常泄露连接信息。
        Effect.catchCause((cause) => {
          const reasons = cause.reasons.map((reason) =>
            Cause.isInterruptReason(reason)
              ? reason
              : Cause.makeDieReason(new Error('核心运行时释放失败')),
          )
          return Effect.failCause(Cause.fromReasons<never>(reasons))
        }),
      ),
  )
}

/** 首次异常退出时唤醒停机，后续通知不覆盖原始故障。 */
export function createWorkerExitCoordinator(
  requestShutdown: (info: HatchetWorkerExitInfo) => void,
) {
  let failure: HatchetWorkerExitInfo | undefined
  return {
    onUnexpectedExit: (info: HatchetWorkerExitInfo) => {
      if (failure !== undefined) {
        return
      }
      failure = info
      requestShutdown(info)
    },
    getFailure: () => failure,
  }
}

function requestProcessShutdownForWorkerExit(info: HatchetWorkerExitInfo): void {
  process.exitCode = 1
  process.stderr.write(
    `✗ Hatchet Worker(${info.workerName}) 非预期终止（${info.reason}）：${info.error.message}\n`,
  )
  process.emit('SIGTERM', 'SIGTERM')
}

/** 启动绑定当前 `Scope` 的 Hatchet Worker（被 `worker.ts` 与 `server.ts` 在 `APP_ROLE=all|worker` 下共同复用） */
export function startAppWorker(params: {
  readonly env: AppEnv
  readonly runtime: ManagedRuntime.ManagedRuntime<CoreAppServices, Error>
  readonly wideEventSink: WideEventSinkShape
  readonly workerName?: string
  readonly health?: HealthRegistryShape
  readonly onUnexpectedExit?: (info: HatchetWorkerExitInfo) => void
}) {
  return Effect.gen(function* () {
    const services = yield* params.runtime.contextEffect
    const hatchet = Context.get(services, HatchetService)
    const health = params.health ?? Context.get(services, HealthRegistry)
    const onUnexpectedExit =
      params.onUnexpectedExit ??
      createWorkerExitCoordinator(requestProcessShutdownForWorkerExit).onUnexpectedExit

    yield* hatchet.startWorker({
      workerName: params.workerName ?? `${params.env.OTEL_SERVICE_NAME}-worker`,
      slots: params.env.HATCHET_WORKER_SLOTS,
      tasks: createAppHatchetTasks(
        Context.get(services, WebhookService).processingEnabled,
        params.env,
      ),
      runtime: params.runtime,
      wideEventSink: params.wideEventSink,
      health,
      onUnexpectedExit,
    })
  })
}
