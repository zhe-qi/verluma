import process from 'node:process'

import { Hatchet } from '@hatchet-dev/typescript-sdk'
import {
  NonRetryableError,
  Or,
  type DurableContext,
  type Context as HatchetContext,
  RetryAfterError,
  type BaseWorkflowDeclaration,
  type Concurrency,
  type Duration,
  type JsonObject,
} from '@hatchet-dev/typescript-sdk/v1'
import { Cause, Clock, Context, Effect, Exit, Layer, Option, Schedule, type Scope } from 'effect'
import { type z } from 'zod'

import { appError, compactDefined, isAppErrorLike, type AppError } from '#shared/errors'
import { CurrentRequestContext } from '#shared/request-context'
import { toError } from '#shared/to-error'
import { ERROR_CATALOG } from '@verluma/contract/errors'
import {
  CurrentWideEvent,
  HealthRegistry,
  createWideEventCollector,
  type EffectRuntimeLike,
  type HealthRegistryShape,
  type WideEventSinkShape,
} from '@verluma/runtime'

import type { AppEnv } from './env.ts'

export interface EffectTaskContext {
  readonly runId: string
  readonly waitForSignal?: (params: {
    readonly eventKey: string
    readonly scope: string
    readonly since: string
    readonly deadline: string
  }) => Promise<void>
  readonly pushSignal?: (eventKey: string, scope: string, data: JsonObject) => Promise<void>
  readonly taskName: string
  readonly attempt: number
  readonly traceId: string
  readonly signal: AbortSignal
}

/**
 * 强类型任务描述符：同时约束派发侧 `hatchet.runNoWait(task, input)` 的载荷类型与 Worker 执行期的 Zod 运行时校验。
 */
export interface EffectTaskDescriptor<TInput extends JsonObject = JsonObject> {
  readonly name: string
  readonly inputSchema: z.ZodType<TInput>
}

export function defineTaskDescriptor<TInput extends JsonObject>(
  name: string,
  inputSchema: z.ZodType<TInput>,
): EffectTaskDescriptor<TInput> {
  return { name, inputSchema }
}

export interface EffectTaskDefinition<
  TInput extends JsonObject = JsonObject,
  TOutput extends Record<string, unknown> = Record<string, unknown>,
  E = unknown,
  R = never,
> extends EffectTaskDescriptor<TInput> {
  readonly enabled?: (env: AppEnv) => boolean
  readonly durable?: boolean
  readonly outbox?: boolean
  readonly description?: string
  readonly retries?: number
  readonly executionTimeout?: Duration
  readonly onCrons?: readonly string[]
  readonly scheduleTimeout?: Duration
  readonly slotCost?: number
  readonly concurrency?: Concurrency
  /** 仅用于定时任务，明确确认本轮没有工作时省略开发终端摘要。 */
  readonly isIdle?: (output: TOutput) => boolean
  readonly run: (input: TInput, ctx: EffectTaskContext) => Effect.Effect<TOutput, E, R>
}

/**
 * 类型擦除后的任务注册句柄（保留 `EffectTaskDescriptor<TInput>` 以支持直接强类型派发），
 * 允许不同输入/输出类型的 Effect 任务统一注册到同一个 Worker。
 */
export interface RegisteredEffectTask<
  R = never,
  TInput extends JsonObject = JsonObject,
> extends EffectTaskDescriptor<TInput> {
  readonly enabled?: (env: AppEnv) => boolean
  readonly durable?: boolean
  readonly outbox?: boolean
  readonly description?: string
  readonly retries: number
  readonly executionTimeout: Duration
  readonly onCrons?: readonly string[]
  readonly scheduleTimeout?: Duration
  readonly slotCost?: number
  readonly concurrency?: Concurrency
  readonly execute: (
    input: Record<string, unknown>,
    ctx: EffectTaskContext,
  ) => Effect.Effect<Record<string, unknown>, unknown, R>
}

/**
 * 定义基于 Effect v4 的 Hatchet v1 任务：
 * - 通过 `inputSchema`（Zod v4）自动推导 `input` 类型并在执行前做运行时校验（非法输入映射为不可重试的 `VALIDATION_ERROR`）；
 * - 执行期自动接管 `WideEvent` 按 Step 落盘、`AbortSignal` 中断透传与基于 `ERROR_CATALOG.retryable` 的重试分类。
 */
export function defineEffectTask<
  TInput extends JsonObject,
  TOutput extends Record<string, unknown>,
  E = unknown,
  R = never,
>(spec: EffectTaskDefinition<TInput, TOutput, E, R>): RegisteredEffectTask<R, TInput> {
  return {
    name: spec.name,
    inputSchema: spec.inputSchema,
    ...compactDefined({
      enabled: spec.enabled,
      durable: spec.durable,
      outbox: spec.outbox,
      description: spec.description,
      onCrons: spec.onCrons,
      concurrency: spec.concurrency,
      slotCost: spec.slotCost,
      scheduleTimeout: spec.scheduleTimeout,
    }),
    retries: spec.retries ?? 3,
    executionTimeout: spec.executionTimeout ?? '60s',
    execute: (rawInput, ctx) =>
      Effect.gen(function* () {
        const parsed = spec.inputSchema.safeParse(rawInput)
        if (!parsed.success) {
          return yield* appError('VALIDATION_ERROR', undefined, {
            why: `Hatchet 任务 ${spec.name} 输入载荷校验失败`,
          })
        }
        if (spec.outbox && parsed.data['outboxEventId'] !== undefined) {
          const wide = yield* CurrentWideEvent
          wide?.addField('outboxEventId', parsed.data['outboxEventId'])
        }
        const output = yield* spec.run(parsed.data, ctx)
        if (spec.onCrons?.length && spec.isIdle?.(output)) {
          const wide = yield* CurrentWideEvent
          wide?.addField('jobIdle', true)
        }
        return output
      }),
  }
}

/**
 * 将 Effect 失败原因分类为 Hatchet 重试语义（目录允许重试时，任务仍可因预算耗尽明确禁止重试）：
 * - 限流错误（`RATE_LIMITED`） -> `RetryAfterError`（退避 30s 后重试）
 * - 确定性业务错误（`retryable === false`） -> `NonRetryableError`（禁止无意义重试）
 * - 瞬时故障（`retryable === true`，如 5xx / `OPTIMISTIC_LOCK_CONFLICT` / `IDEMPOTENCY_IN_FLIGHT` / 网络抖动） -> 普通 `Error`（交由 Hatchet 重试）
 */
export function classifyTaskFailure(failure: unknown): Error {
  if (failure instanceof NonRetryableError || failure instanceof RetryAfterError) {
    return failure
  }

  if (isAppErrorLike(failure)) {
    if (!isRetryableTaskFailure(failure)) {
      return new NonRetryableError(`[${failure.code}] ${failure.message}`)
    }
    if (failure.code === 'RATE_LIMITED') {
      return new RetryAfterError(failure.message, { after: '30s' })
    }
    return new Error(`[${failure.code}] ${failure.message}`, { cause: failure })
  }

  if (failure instanceof Error) {
    return failure
  }

  return new Error(String(failure))
}

export function isRetryableTaskFailure(failure: unknown): boolean {
  if (isAppErrorLike(failure)) {
    return failure.retryable !== false && ERROR_CATALOG[failure.code].retryable
  }
  return !(failure instanceof NonRetryableError)
}

/**
 * 按 Step 执行单个 Effect 任务并保证 1 条独立宽事件落地（防止长任务中途崩溃丢失日志），同时透传 `AbortSignal` 中断 Fiber。
 */
export async function executeEffectTaskStep<R, TInput extends JsonObject = JsonObject>(params: {
  readonly task: RegisteredEffectTask<R, TInput>
  readonly input: Record<string, unknown>
  readonly ctx: EffectTaskContext
  readonly runtime: EffectRuntimeLike<R>
  readonly wideEventSink: WideEventSinkShape
}): Promise<Record<string, unknown>> {
  const baseContext = await params.runtime.context()
  const runWithBase = Effect.runPromiseWith(baseContext)
  const clock = Context.get(baseContext, Clock.Clock)
  const wideEvent = createWideEventCollector({
    kind: 'job',
    traceId: params.ctx.traceId,
    startedAtMs: clock.currentTimeMillisUnsafe(),
    startedAtMonotonicNanos: clock.monotonicTimeNanosUnsafe(),
    jobName: params.task.name,
  })
  wideEvent.addFields({ runId: params.ctx.runId, attempt: params.ctx.attempt })
  wideEvent.set({
    stepName: `attempt-${params.ctx.attempt}`,
  })

  try {
    // 同时注入 CurrentWideEvent 与 CurrentRequestContext，确保后台任务审计日志保留原始 traceId
    const stepContext = Context.add(
      Context.add(baseContext, CurrentWideEvent, wideEvent),
      CurrentRequestContext,
      {
        traceId: params.ctx.traceId,
        ipAddress: null,
        userAgent: `hatchet-worker/${params.task.name}`,
        authMode: 'public',
        sessionId: null,
        user: null,
      },
    )
    const exit = await Effect.runPromiseExitWith(stepContext)(
      params.task.execute(params.input, params.ctx),
      { signal: params.ctx.signal },
    )

    if (Exit.isSuccess(exit)) {
      wideEvent.set({ statusCode: 200 })
      return exit.value
    }

    if (Cause.hasInterruptsOnly(exit.cause)) {
      wideEvent.recordError({
        errorTag: 'TaskInterrupted',
        why: 'Hatchet 任务收到取消或超时信号，Effect Fiber 已安全中断',
      })
      throw new Error(`任务 ${params.task.name} 已被取消或超时中断`)
    }

    const failure = Cause.squash(exit.cause)
    const classified = classifyTaskFailure(failure)
    if (isAppErrorLike(failure)) {
      wideEvent.recordError({
        errorTag: failure._tag,
        errorCode: failure.code,
        why: failure.why ?? failure.message,
        ...(failure.fix !== undefined ? { fix: failure.fix } : {}),
      })
    } else {
      wideEvent.recordError({
        errorTag: classified.name || 'Error',
        why: classified.message,
      })
    }
    throw classified
  } finally {
    try {
      const event = wideEvent.finalize(
        clock.currentTimeMillisUnsafe(),
        clock.monotonicTimeNanosUnsafe(),
      )
      if (params.wideEventSink.emitSync) {
        params.wideEventSink.emitSync(event)
      } else {
        await runWithBase(params.wideEventSink.emit(event))
      }
    } catch {
      process.emitWarning(`Hatchet 任务宽事件上报失败（traceId=${params.ctx.traceId}）`)
    }
  }
}

export interface EnqueuedJobRecord {
  readonly runId: string
  readonly taskName: string
  readonly input: Record<string, unknown>
  readonly traceId: string
  readonly metadata?: Readonly<Record<string, string>>
}

export const HATCHET_WORKER_HEALTH_PROBE_NAME = 'hatchet-worker'

export type HatchetWorkerHealthState = 'starting' | 'running' | 'stopped' | 'failed'

export interface HatchetWorkerExitInfo {
  readonly workerName: string
  readonly reason: 'error' | 'unexpected_exit'
  readonly error: Error
}

export interface HatchetLiveWorkerLike {
  readonly registerWorkflows: (
    workflows: BaseWorkflowDeclaration<JsonObject, JsonObject>[],
  ) => Promise<void>
  readonly start: () => Promise<void>
  readonly stop: () => Promise<void>
  readonly isListenerReady: () => Promise<boolean>
}

export interface HatchetLiveClientLike {
  readonly cancel?: (id: string) => Promise<unknown>
  readonly runStatus?: (id: string) => Promise<string>
  readonly runNoWait: (
    workflowName: string,
    input: JsonObject,
    options?: { readonly additionalMetadata?: Record<string, string> },
  ) => Promise<{
    readonly workflowRunId:
      | Promise<string | { readonly workflowRunId: string }>
      | string
      | { readonly workflowRunId: string }
  }>
  readonly durableTask?: (
    options: Parameters<Hatchet['durableTask']>[0],
  ) => BaseWorkflowDeclaration<JsonObject, JsonObject>
  readonly pushSignal?: NonNullable<EffectTaskContext['pushSignal']>
  readonly task: (
    options: Parameters<Hatchet['task']>[0],
  ) => BaseWorkflowDeclaration<JsonObject, JsonObject>
  readonly worker: (
    name: string,
    options: {
      readonly slots: number
      readonly durableSlots?: number
      readonly handleKill: boolean
    },
  ) => Promise<HatchetLiveWorkerLike>
}

export interface HatchetWorkerLifecycleState {
  status: HatchetWorkerHealthState
  stopping: boolean
  failureMessage?: string
}

export function adaptHatchetClient(client: Hatchet): HatchetLiveClientLike {
  return {
    cancel: (id) => client.runs.cancel({ ids: [id] }),
    runStatus: (id) => client.runs.get_status(id),
    runNoWait: (name, input, options) => client.runNoWait(name, input, options),
    task: client.task.bind(client),
    durableTask: client.durableTask.bind(client),
    pushSignal: async (eventKey, scope, data) => {
      await client.events.push(eventKey, data, { scope })
    },
    worker: async (name, options) => {
      // SDK 1.51 即使 handleKill=false，仍在 InternalWorker 的同步构造中注册两个
      // 信号监听并立即开始停机，导致摘流期间把正常退出误报成故障。只撤销本次构造
      // 同步追加的监听，不能跨 await 捕获其他组件注册的处理器。
      const signals = ['SIGTERM', 'SIGINT'] as const
      const before = signals.map((signal) => process.rawListeners(signal))
      const starting = client.worker(name, options)
      for (const [index, signal] of signals.entries()) {
        const added = process
          .rawListeners(signal)
          .filter((listener) => !before[index]!.includes(listener))
        if (!options.handleKill && added.length === 1) {
          process.off(signal, added[0]!)
        }
      }
      const worker = await starting
      return {
        registerWorkflows: (workflows) => worker.registerWorkflows(workflows),
        start: () => worker.start(),
        stop: () => worker.stop(),
        isListenerReady: async () => {
          // Lite 的详情接口返回心跳但不返回监听时间；只取得 workerId 时还不能接单。
          const workerId = worker._internal.workerId
          if (!workerId) {
            return false
          }
          const registered = await client.workers.get(workerId)
          return registered.status === 'ACTIVE' && Boolean(registered.lastHeartbeatAt)
        },
      }
    },
  }
}

export const registerWorkerHealthProbe = (
  workerName: string,
  state: HatchetWorkerLifecycleState,
  explicitHealth?: HealthRegistryShape,
) =>
  Effect.gen(function* () {
    const maybeHealth =
      explicitHealth !== undefined
        ? Option.some(explicitHealth)
        : yield* Effect.serviceOption(HealthRegistry)
    if (Option.isSome(maybeHealth)) {
      yield* maybeHealth.value.registerScoped({
        name: HATCHET_WORKER_HEALTH_PROBE_NAME,
        timeoutMs: 1_000,
        check: Effect.suspend(() => {
          if (state.status === 'running') {
            return Effect.void
          }
          return Effect.fail(
            new Error(
              state.failureMessage ??
                `Hatchet Worker(${workerName}) 当前未处于运行态（status=${state.status}）`,
            ),
          )
        }),
      })
    }
  })

const emitWorkerLoopError = (
  workerName: string,
  errorTag: 'HatchetWorkerLoopError' | 'HatchetWorkerUnexpectedExit',
  why: string,
  wideEventSink: WideEventSinkShape,
) =>
  Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis
    const errorEvent = createWideEventCollector({
      kind: 'job',
      traceId: `worker-${workerName}`,
      startedAtMs: nowMs,
      jobName: workerName,
    })
    errorEvent.recordError({
      errorTag,
      why,
    })
    yield* wideEventSink.emit(errorEvent.finalize(nowMs))
    // 忽略原因：诊断上报失败不能掩盖任务错误。
  }).pipe(Effect.ignore)

export interface HatchetServiceShape {
  /** 当前引擎能接收需可靠投递的任务。 */
  readonly cancelRun: (id: string) => Effect.Effect<boolean>
  readonly runState: (id: string) => Effect.Effect<'active' | 'finished' | 'unknown'>
  readonly outboxDeliveryEnabled: boolean
  /** 强类型异步派发任务（通过 `EffectTaskDescriptor` 在编译期锁定任务名与载荷结构） */
  readonly runNoWait: <TInput extends JsonObject>(
    task: EffectTaskDescriptor<TInput>,
    input: TInput,
    options?: {
      readonly traceId?: string
      readonly metadata?: Readonly<Record<string, string>>
    },
  ) => Effect.Effect<{ readonly runId: string }, AppError>
  /** 启动绑定 `Scope` 的 Worker：自动注册健康探针，监控非主动停机的异常退出，并在停机释放 `Scope` 时自动调用 `worker.stop()` 逆序收口 */
  readonly startWorker: <R>(params: {
    readonly workerName: string
    readonly slots?: number
    // oxlint-disable-next-line typescript/no-explicit-any -- 同一 Worker 需注册不同 TInput 的任务列表
    readonly tasks: readonly RegisteredEffectTask<R, any>[]
    readonly runtime: EffectRuntimeLike<R>
    readonly wideEventSink: WideEventSinkShape
    /** 可选健康检查注册中心；未传入时自动尝试从当前 Effect Context 解析 `HealthRegistry` */
    readonly health?: HealthRegistryShape
    /** 非主动停机引起的 `worker.start()` 异常或提前退出回调（供独立 Worker 桥接非零退出） */
    readonly onUnexpectedExit?: (info: HatchetWorkerExitInfo) => void
  }) => Effect.Effect<void, AppError, Scope.Scope>
}

export interface HatchetStubController {
  readonly enqueued: EnqueuedJobRecord[]
  readonly failNextEnqueue: (errorMessage?: string) => void
  /** 模拟运行中 Worker 发生不可恢复故障或意外退出，用于单测验证探针降级与进程退出联动 */
  readonly simulateUnexpectedExit: (error?: Error) => void
  readonly executeRegisteredTask: (
    taskName: string,
    input: Record<string, unknown>,
    options?: {
      readonly runId?: string
      readonly attempt?: number
      readonly traceId?: string
      readonly signal?: AbortSignal
    },
  ) => Promise<Record<string, unknown>>
}

/**
 * Hatchet v1 异步任务与工作流底座服务：
 * - 生产走 `layerLive` 对接真实 Hatchet v1 引擎（`handleKill: false`，停机由 Effect `bootstrap` 统一编排）；
 * - 测试通过 `#testing/stubs/hatchet.stub` 提供内存 Stub 适配器。
 */
export class HatchetService extends Context.Service<HatchetService, HatchetServiceShape>()(
  '@verluma/api/HatchetService',
) {
  static layerLive(params: {
    readonly token: string
    readonly createClient?: (token: string) => HatchetLiveClientLike
  }) {
    return Layer.effect(
      HatchetService,
      Effect.gen(function* () {
        if (params.token.trim().length === 0) {
          return yield* Effect.fail(
            new Error('HATCHET_PROVIDER=real 时必须配置 HATCHET_CLIENT_TOKEN'),
          )
        }
        const client: HatchetLiveClientLike = params.createClient
          ? params.createClient(params.token)
          : adaptHatchetClient(Hatchet.init({ token: params.token }))

        return HatchetService.of({
          outboxDeliveryEnabled: true,
          cancelRun: (id) =>
            Effect.promise(
              async () =>
                client.cancel?.(id).then(
                  () => true,
                  () => false,
                ) ?? false,
            ),
          runState: (id) =>
            Effect.promise(async () => {
              const status = await client.runStatus?.(id).catch(() => 'UNKNOWN')
              if (status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED') {
                return 'finished' as const
              }
              if (status === 'QUEUED' || status === 'RUNNING') {
                return 'active' as const
              }
              return 'unknown' as const
            }),
          runNoWait: (task, input, options) =>
            Effect.tryPromise({
              try: async () => {
                const additionalMetadata: Record<string, string> = {
                  ...options?.metadata,
                  ...(options?.traceId !== undefined ? { traceId: options.traceId } : {}),
                }
                const runRef = await client.runNoWait(task.name, input, {
                  additionalMetadata,
                })
                const rawRunId = await runRef.workflowRunId
                const runId = typeof rawRunId === 'string' ? rawRunId : rawRunId.workflowRunId
                return { runId }
              },
              catch: (cause) =>
                appError('INTERNAL_SERVER_ERROR', undefined, {
                  cause,
                  why: `Hatchet 任务投递失败：${task.name}`,
                }),
            }),

          startWorker: ({
            workerName,
            slots = 16,
            tasks,
            runtime,
            wideEventSink,
            health,
            onUnexpectedExit,
          }) =>
            Effect.gen(function* () {
              if (
                !Number.isSafeInteger(slots) ||
                slots < 1 ||
                tasks.some(
                  (t) =>
                    t.slotCost !== undefined &&
                    (t.durable ||
                      !Number.isSafeInteger(t.slotCost) ||
                      t.slotCost < 1 ||
                      t.slotCost > slots),
                )
              ) {
                return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
                  why: 'Worker 槽位或文件任务权重无效',
                })
              }
              const state: HatchetWorkerLifecycleState = {
                status: 'starting',
                stopping: false,
              }

              yield* registerWorkerHealthProbe(workerName, state, health)

              const { worker, workflows } = yield* Effect.acquireRelease(
                Effect.tryPromise({
                  try: async () => {
                    const workflows = tasks.map((task) => {
                      const options = {
                        name: task.name,
                        ...(task.description !== undefined && { description: task.description }),
                        retries: task.retries,
                        executionTimeout: task.executionTimeout,
                        ...(task.scheduleTimeout && { scheduleTimeout: task.scheduleTimeout }),
                        ...(task.onCrons !== undefined && { onCrons: [...task.onCrons] }),
                        ...(task.concurrency !== undefined && { concurrency: task.concurrency }),
                      }
                      const execute = async (
                        input: JsonObject,
                        ctx: HatchetContext<JsonObject>,
                        waitForSignal?: EffectTaskContext['waitForSignal'],
                      ) => {
                        const metadata = ctx.additionalMetadata() as Record<string, unknown>
                        const traceId =
                          typeof metadata.traceId === 'string' && metadata.traceId.length > 0
                            ? metadata.traceId
                            : ctx.workflowRunId()
                        const output = await executeEffectTaskStep({
                          task,
                          input,
                          ctx: {
                            runId: ctx.workflowRunId(),
                            taskName: task.name,
                            attempt: ctx.retryCount() + 1,
                            traceId,
                            signal: ctx.abortController.signal,
                            ...(waitForSignal && { waitForSignal }),
                            ...(client.pushSignal && { pushSignal: client.pushSignal }),
                          },
                          runtime,
                          wideEventSink,
                        })
                        return output as JsonObject
                      }
                      if (!task.durable) {
                        return client.task({
                          ...options,
                          ...(task.slotCost && { slotCost: task.slotCost }),
                          fn: execute,
                        })
                      }
                      if (!client.durableTask) {
                        throw new Error('当前 Hatchet 客户端不支持持久等待')
                      }
                      return client.durableTask({
                        ...options,
                        fn: (input: JsonObject, ctx: DurableContext<JsonObject>) =>
                          execute(input, ctx, async ({ eventKey, scope, since, deadline }) => {
                            // SDK 将 now 写入持久日志。同一等待在 Worker 重放时生成相同的定时条件。
                            const now = await ctx.now()
                            const seconds = Math.max(
                              1,
                              Math.ceil(
                                (Temporal.Instant.from(deadline).epochMilliseconds -
                                  now.getTime()) /
                                  1000,
                              ),
                            )
                            await ctx.waitFor(
                              Or(
                                { eventKey, scope, expression: 'true', considerEventsSince: since },
                                { sleepFor: `${seconds}s` },
                              ),
                              scope,
                            )
                          }),
                      })
                    })
                    // 交由 Effect bootstrap(Scope) 统一处理 SIGTERM，避免 Hatchet 抢占信号导致停机失序
                    const created = await client.worker(workerName, {
                      slots,
                      // 任务在 Worker 创建后注册，SDK 无法从构造参数推导持久任务槽位。
                      ...(tasks.some((task) => task.durable) && { durableSlots: slots }),
                      handleKill: false,
                    })
                    return { worker: created, workflows }
                  },
                  catch: (cause) => {
                    state.status = 'failed'
                    state.failureMessage =
                      cause instanceof Error
                        ? cause.message
                        : `Hatchet Worker 启动失败：${workerName}`
                    return appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: `Hatchet Worker 启动失败：${workerName}`,
                    })
                  },
                }),
                ({ worker: acquiredWorker }) =>
                  Effect.uninterruptible(
                    Effect.gen(function* () {
                      state.stopping = true
                      if (state.status !== 'failed') {
                        state.status = 'stopped'
                      }
                      // 忽略原因：退出时停止失败不覆盖原始退出原因。
                      yield* Effect.tryPromise(() => acquiredWorker.stop()).pipe(Effect.ignore)
                    }),
                  ),
              )

              yield* Effect.tryPromise({
                try: () => worker.registerWorkflows(workflows),
                catch: (cause) =>
                  appError('INTERNAL_SERVER_ERROR', undefined, {
                    cause,
                    why: `Hatchet Worker 注册工作流失败：${workerName}`,
                  }),
              })
              const startPromise = worker.start()
              // oxlint-disable-next-line verluma/no-empty-catch -- 先接住启动拒绝，waitForLoop 会从同一个 Promise 取得原始错误。
              void startPromise.catch(() => undefined)
              const waitForLoop = Effect.tryPromise({
                try: () => startPromise,
                catch: toError,
              })
              const waitForListener = Effect.tryPromise(() => worker.isListenerReady()).pipe(
                Effect.catch(() => Effect.succeed(false)),
                Effect.repeat({ schedule: Schedule.spaced(200), until: (ready) => ready }),
                Effect.timeoutOption(15_000),
              )
              yield* Effect.raceFirst(
                waitForListener.pipe(
                  Effect.flatMap((ready) =>
                    Option.isSome(ready)
                      ? Effect.void
                      : appError('INTERNAL_SERVER_ERROR', undefined, {
                          why: `Hatchet Worker(${workerName}) 等待监听流就绪超时`,
                        }),
                  ),
                ),
                waitForLoop.pipe(
                  Effect.mapError((cause) =>
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: `Hatchet Worker(${workerName}) 在监听流就绪前失败`,
                    }),
                  ),
                  Effect.andThen(
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      why: `Hatchet Worker(${workerName}) 在监听流就绪前退出`,
                    }),
                  ),
                ),
              )
              state.status = 'running'

              yield* Effect.forkScoped(
                Effect.gen(function* () {
                  const exit = yield* Effect.exit(waitForLoop)

                  // 主动停机（Scope 关闭触发 release -> state.stopping = true）时，start() 退出属预期行为
                  if (state.stopping) {
                    return
                  }

                  if (Exit.isFailure(exit)) {
                    if (Cause.hasInterruptsOnly(exit.cause)) {
                      return
                    }
                    const failure = Cause.squash(exit.cause)
                    const error =
                      failure instanceof Error ? failure : new Error(Cause.pretty(exit.cause))
                    state.status = 'failed'
                    state.failureMessage = error.message
                    yield* emitWorkerLoopError(
                      workerName,
                      'HatchetWorkerLoopError',
                      error.message,
                      wideEventSink,
                    )
                    yield* Effect.try(() => {
                      onUnexpectedExit?.({ workerName, reason: 'error', error })
                      // 忽略原因：故障回调异常不能替换 Worker 错误。
                    }).pipe(Effect.ignore)
                    return
                  }

                  const unexpectedErr = new Error(
                    `Hatchet Worker(${workerName}) 在未收到停机指令的情况下意外退出`,
                  )
                  state.status = 'failed'
                  state.failureMessage = unexpectedErr.message
                  yield* emitWorkerLoopError(
                    workerName,
                    'HatchetWorkerUnexpectedExit',
                    unexpectedErr.message,
                    wideEventSink,
                  )
                  yield* Effect.try(() => {
                    onUnexpectedExit?.({
                      workerName,
                      reason: 'unexpected_exit',
                      error: unexpectedErr,
                    })
                    // 忽略原因：通知异常不能覆盖意外退出原因。
                  }).pipe(Effect.ignore)
                }),
                { startImmediately: true },
              )

              // LIFO 顺序最先执行：Scope 关闭时先标记 stopping=true，杜绝与后台监控 Fiber 竞态误报异常退出
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  state.stopping = true
                  if (state.status !== 'failed') {
                    state.status = 'stopped'
                  }
                }),
              )
            }),
        })
      }),
    )
  }
}
