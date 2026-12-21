import { randomUUID } from 'node:crypto'

import { Effect, Layer } from 'effect'

import {
  HatchetService,
  executeEffectTaskStep,
  registerWorkerHealthProbe,
  type EnqueuedJobRecord,
  type HatchetStubController,
  type HatchetWorkerExitInfo,
  type HatchetWorkerLifecycleState,
  type RegisteredEffectTask,
} from '#infra/hatchet.layer'
import { appError } from '#shared/errors'
import type { EffectRuntimeLike, WideEventSinkShape } from '@verluma/runtime'

/**
 * 对称测试 / 本地无引擎开发 Stub Layer：
 * 返回 `{ layer, controller }`（若只需 Layer 可直接调 `hatchetLayerStub()`），可记录所有 `runNoWait` 并原地触发任务执行。
 */
export function createHatchetStub(outboxDeliveryEnabled = true) {
  const enqueued: EnqueuedJobRecord[] = []
  let nextEnqueueFailure: string | null = null
  let registeredRuntime: {
    readonly workerName: string
    readonly state: HatchetWorkerLifecycleState
    readonly onUnexpectedExit?: (info: HatchetWorkerExitInfo) => void
    readonly tasks: ReadonlyMap<string, RegisteredEffectTask<never>>
    readonly runtime: EffectRuntimeLike<never>
    readonly wideEventSink: WideEventSinkShape
  } | null = null

  const controller: HatchetStubController = {
    enqueued,
    failNextEnqueue: (message = '模拟 Hatchet 引擎短暂不可用') => {
      nextEnqueueFailure = message
    },
    simulateUnexpectedExit: (error) => {
      if (!registeredRuntime || registeredRuntime.state.stopping) {
        return
      }
      const resolvedError =
        error ??
        new Error(
          `Hatchet Worker(${registeredRuntime.workerName}) 在未收到停机指令的情况下意外退出`,
        )
      registeredRuntime.state.status = 'failed'
      registeredRuntime.state.failureMessage = resolvedError.message
      registeredRuntime.onUnexpectedExit?.({
        workerName: registeredRuntime.workerName,
        reason: error !== undefined ? 'error' : 'unexpected_exit',
        error: resolvedError,
      })
    },
    executeRegisteredTask: async (taskName, input, options) => {
      if (!registeredRuntime) {
        throw new Error('Stub Worker 尚未启动，请先调用 startWorker 注册任务')
      }
      const task = registeredRuntime.tasks.get(taskName)
      if (!task) {
        throw new Error(`未注册的 Hatchet 任务：${taskName}`)
      }
      return executeEffectTaskStep({
        task,
        input,
        ctx: {
          runId: options?.runId ?? `stub-run-${randomUUID()}`,
          taskName,
          attempt: options?.attempt ?? 1,
          traceId: options?.traceId ?? `stub-trace-${randomUUID()}`,
          signal: options?.signal ?? new AbortController().signal,
        },
        runtime: registeredRuntime.runtime,
        wideEventSink: registeredRuntime.wideEventSink,
      })
    },
  }

  const layer = Layer.succeed(
    HatchetService,
    HatchetService.of({
      outboxDeliveryEnabled,
      cancelRun: () => Effect.succeed(true),
      runState: () => Effect.succeed('unknown'),
      runNoWait: (task, input, options) =>
        Effect.gen(function* () {
          if (nextEnqueueFailure !== null) {
            const msg = nextEnqueueFailure
            nextEnqueueFailure = null
            return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
              why: msg,
            })
          }
          const runId = `stub-run-${enqueued.length + 1}`
          enqueued.push({
            runId,
            taskName: task.name,
            input: { ...input },
            traceId: options?.traceId ?? runId,
            ...(options?.metadata !== undefined ? { metadata: options.metadata } : {}),
          })
          return { runId }
        }),

      startWorker: ({ workerName, tasks, runtime, wideEventSink, health, onUnexpectedExit }) =>
        Effect.gen(function* () {
          const state: HatchetWorkerLifecycleState = {
            status: 'running',
            stopping: false,
          }
          yield* registerWorkerHealthProbe(workerName, state, health)
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const taskMap = new Map<string, RegisteredEffectTask<never>>()
              for (const task of tasks) {
                taskMap.set(task.name, task as RegisteredEffectTask<never>)
              }
              registeredRuntime = {
                workerName,
                state,
                ...(onUnexpectedExit !== undefined ? { onUnexpectedExit } : {}),
                tasks: taskMap,
                runtime: runtime as EffectRuntimeLike<never>,
                wideEventSink,
              }
              return taskMap
            }),
            () =>
              Effect.sync(() => {
                state.stopping = true
                if (state.status !== 'failed') {
                  state.status = 'stopped'
                }
                registeredRuntime = null
              }),
          )
        }),
    }),
  )

  return { layer, controller }
}

export function hatchetLayerStub() {
  // 本地无引擎模式只保存意图，切换到真实 Worker 后补投。
  return createHatchetStub(false).layer
}
