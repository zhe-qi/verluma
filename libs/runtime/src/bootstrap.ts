import process from 'node:process'

import { Cause, Context, Deferred, Effect, Exit, Layer, Ref, Scope } from 'effect'

import { HealthRegistry } from './health.ts'

export const DEFAULT_DRAIN_DELAY_MS = 5_000
export const DEFAULT_HARD_KILL_TIMEOUT_MS = 15_000
export const DEFAULT_SSE_RETRY_MS = 3_000

/**
 * 供 HTTP 入口、Hatchet Worker 等外部边界复用的最小 Effect Runtime 抽象（避免基础设施层反依赖 HTTP 适配层）。
 */
export interface EffectRuntimeLike<R = never> {
  readonly context: () => Promise<Context.Context<R>>
}

export type ShutdownSignal = 'SIGTERM' | 'SIGINT' | 'MANUAL'

/** 优雅停机广播给活跃 SSE 长连接的收口指令 */
export interface SseCloseDirective {
  readonly event: 'close'
  readonly retryMs: number
  readonly reason: string
}

export type SseCloseHandler = (directive: SseCloseDirective) => void | Promise<void>

export interface ShutdownControllerShape {
  /** 全局停机信号：供 SSE 流、长轮询与外部请求统一监听收口 */
  readonly signal: AbortSignal
  readonly isShuttingDown: Effect.Effect<boolean>
  readonly registerSseClose: (handler: SseCloseHandler) => Effect.Effect<Effect.Effect<void>>
  readonly registerSseCloseScoped: (
    handler: SseCloseHandler,
  ) => Effect.Effect<void, never, Scope.Scope>
  /** 先向所有活跃 SSE 广播 `event: close` + `retry`，再触发全局 `AbortController.abort()` */
  readonly beginShutdown: (reason?: string) => Effect.Effect<void>
}

export interface ShutdownControllerOptions {
  readonly sseRetryMs?: number
}

/**
 * 停机协调控制器：集中管理全局 `AbortController` 与 SSE 优雅收口通知，避免长连接卡满停机预算。
 */
export class ShutdownController extends Context.Service<
  ShutdownController,
  ShutdownControllerShape
>()('@verluma/runtime/ShutdownController') {
  static layer(options?: ShutdownControllerOptions) {
    return Layer.effect(
      ShutdownController,
      Effect.gen(function* () {
        const sseRetryMs = options?.sseRetryMs ?? DEFAULT_SSE_RETRY_MS
        const abortController = new AbortController()
        const shuttingDownRef = yield* Ref.make(false)
        const sseHandlers = new Set<SseCloseHandler>()

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            sseHandlers.clear()
          }),
        )

        const registerSseClose = Effect.fnUntraced(function* (handler: SseCloseHandler) {
          const alreadyShuttingDown = yield* Ref.get(shuttingDownRef)
          if (alreadyShuttingDown) {
            const directive: SseCloseDirective = {
              event: 'close',
              retryMs: sseRetryMs,
              reason: 'server_shutdown',
            }
            yield* Effect.tryPromise(() => Promise.resolve(handler(directive))).pipe(
              Effect.timeoutOption(2_000),
              Effect.ignore,
            )
            return Effect.void
          }
          yield* Effect.sync(() => {
            sseHandlers.add(handler)
          })
          return Effect.sync(() => {
            sseHandlers.delete(handler)
          })
        })

        const registerSseCloseScoped = Effect.fnUntraced(function* (handler: SseCloseHandler) {
          yield* Effect.acquireRelease(registerSseClose(handler), (unregister) => unregister)
        })

        const beginShutdown = Effect.fnUntraced(function* (reason = 'server_shutdown') {
          const alreadyShuttingDown = yield* Ref.getAndSet(shuttingDownRef, true)
          if (alreadyShuttingDown) {
            return
          }

          const directive: SseCloseDirective = {
            event: 'close',
            retryMs: sseRetryMs,
            reason,
          }

          const snapshot = [...sseHandlers]
          if (snapshot.length > 0) {
            // 有界并发 + 单连接 2s 超时通知所有 SSE 客户端收口，防止半开 TCP 挂起卡死整个停机流程
            yield* Effect.all(
              snapshot.map((handler) =>
                Effect.tryPromise(() => Promise.resolve(handler(directive))).pipe(
                  Effect.timeoutOption(2_000),
                  Effect.ignore,
                ),
              ),
              { concurrency: 10 },
            )
          }

          yield* Effect.sync(() => {
            if (!abortController.signal.aborted) {
              abortController.abort(reason)
            }
          })
        })

        return ShutdownController.of({
          signal: abortController.signal,
          isShuttingDown: Ref.get(shuttingDownRef),
          registerSseClose,
          registerSseCloseScoped,
          beginShutdown,
        })
      }),
    )
  }
}

export type RuntimeServices = HealthRegistry | ShutdownController

export const RuntimeServicesLive = Layer.mergeAll(HealthRegistry.layer, ShutdownController.layer())

export type LifecycleStage =
  | 'started'
  | 'draining'
  | 'sse_closed'
  | 'releasing'
  | 'stopped'
  | 'hard_killed'

export interface HardKillTimerHandle {
  readonly cancel: () => void
}

export interface ManagedLifecycleOptions {
  /** 收到停机信号后 `/readyz = 503` 的摘流等待窗口，默认 5000ms */
  readonly drainDelayMs?: number
  /** 拓扑释放超时后的 `unref` 兜底强杀时间，默认 15000ms */
  readonly hardKillTimeoutMs?: number
  /** 供单测注入的强杀定时器工厂；生产默认使用 `setTimeout(...).unref()` */
  readonly scheduleHardKill?: (timeoutMs: number, onTimeout: () => void) => HardKillTimerHandle
  readonly onForceExit?: (code: number) => void
  readonly onStage?: (stage: LifecycleStage, detail?: string) => void
  /** 层构建完毕后回调（可用于通知测试夹具继续触发停机信号） */
  readonly onReady?: (context: Context.Context<RuntimeServices>) => Effect.Effect<void>
}

function createDefaultHardKillTimer(timeoutMs: number, onTimeout: () => void): HardKillTimerHandle {
  const timer = setTimeout(onTimeout, timeoutMs)
  // 必须 unref，防止兜底定时器本身阻止正常释放后的 Node 进程退出
  timer.unref()
  return {
    cancel: () => {
      clearTimeout(timer)
    },
  }
}

/**
 * 纯 Effect 生命周期状态机：
 * 1. 构建组合 Layer 并绑定顺序释放 Scope（确保严格按拓扑依赖逆序释放）；
 * 2. 构建期间收到外部停机信号时，立即启动强退计时并中断构建；
 * 3. 置 `/readyz = 503` 并等待 `5s` 摘流窗口；
 * 4. 通知 SSE 发送 `event: close` + `retry` 并触发全局 `AbortController`；
 * 5. 启动 `15s` `unref` 兜底强杀定时器并执行拓扑逆序 `Scope.close`；
 * 6. 释放完毕清除兜底定时器。
 */
export function runManagedLifecycle<ROut, E>(
  appLayer: Layer.Layer<ROut, E, RuntimeServices>,
  shutdownSignal: Deferred.Deferred<ShutdownSignal>,
  options?: ManagedLifecycleOptions,
): Effect.Effect<void, E> {
  return Effect.gen(function* () {
    const drainDelayMs = options?.drainDelayMs ?? DEFAULT_DRAIN_DELAY_MS
    const hardKillTimeoutMs = options?.hardKillTimeoutMs ?? DEFAULT_HARD_KILL_TIMEOUT_MS
    const scheduleHardKill = options?.scheduleHardKill ?? createDefaultHardKillTimer
    const onForceExit =
      options?.onForceExit ??
      ((code: number) => {
        process.exit(code)
      })

    // 顺序策略保证所有通过 Layer.effect 注册的 release finalizer 严格按拓扑依赖逆序（LIFO）执行
    const appScope = yield* Scope.make('sequential')
    let timer: HardKillTimerHandle | undefined
    const startHardKillTimer = () => {
      timer ??= scheduleHardKill(hardKillTimeoutMs, () => {
        options?.onStage?.('hard_killed', `超过 ${hardKillTimeoutMs}ms 停机预算，强制退出`)
        onForceExit(1)
      })
    }
    let scopeClosed = false
    const closeAppScopeOnce = (exit: Exit.Exit<unknown, unknown>) =>
      Effect.suspend(() => {
        if (scopeClosed) {
          return Effect.void
        }
        scopeClosed = true
        return Scope.close(appScope, exit)
      })

    yield* Effect.gen(function* () {
      const context = yield* Layer.buildWithScope(RuntimeServicesLive, appScope)
      const health = Context.get(context, HealthRegistry)
      const shutdown = Context.get(context, ShutdownController)
      const composedLayer = Layer.provide(appLayer, Layer.succeedContext(context))

      const startupShutdown = yield* Effect.raceFirst(
        Layer.buildWithScope(composedLayer, appScope).pipe(Effect.as(undefined)),
        Effect.gen(function* () {
          const signal = yield* Deferred.await(shutdownSignal)
          // 败方构建可能卡在不可中断的资源获取或释放中，必须先启动真实计时器。
          startHardKillTimer()
          yield* health.markDraining
          return signal
        }),
      )
      if (startupShutdown === undefined) {
        options?.onStage?.('started')
        if (options?.onReady) {
          yield* options.onReady(context)
        }
      }

      const signal = startupShutdown ?? (yield* Deferred.await(shutdownSignal))

      // 阶段 1：置 /readyz = 503 并等待摘流窗口，让 LB / K8s Service 完成节点摘除
      yield* health.markDraining
      options?.onStage?.('draining', signal)
      if (startupShutdown === undefined && drainDelayMs > 0) {
        yield* Effect.sleep(drainDelayMs)
      }

      // 阶段 2 & 3：提前挂载 15s unref 兜底强杀定时器覆盖 SSE 广播与拓扑逆序释放总预算
      startHardKillTimer()
      yield* shutdown.beginShutdown(signal)
      options?.onStage?.('sse_closed', signal)

      options?.onStage?.('releasing', signal)
      yield* closeAppScopeOnce(Exit.void)
      options?.onStage?.('stopped', signal)
    }).pipe(
      // 无论 onReady 报错还是 Fiber 在等待/摘流期间被中断，确保 appScope 必然释放不泄漏连接池
      Effect.onExit((exit) => closeAppScopeOnce(exit)),
      Effect.ensuring(Effect.sync(() => timer?.cancel())),
    )
  })
}

export interface BootstrapOptions extends Omit<ManagedLifecycleOptions, 'onReady'> {
  /** 停机完毕后是否设置 `process.exitCode` 并退出，默认仅设置 `exitCode` 让事件循环自然排空 */
  readonly writeError?: (line: string) => void
}

/**
 * 进程唯一启动入口（供 `server.ts` / `worker.ts` 一行调用 `bootstrap(ServerLive)`）。
 * 自动接管 `SIGTERM` / `SIGINT` 信号并编排优雅停机全流程。
 */
export async function bootstrap<ROut, E>(
  appLayer: Layer.Layer<ROut, E, RuntimeServices>,
  options?: BootstrapOptions,
): Promise<void> {
  const shutdownSignal = Deferred.makeUnsafe<ShutdownSignal>()
  const writeError =
    options?.writeError ??
    ((line: string) => {
      process.stderr.write(`${line}\n`)
    })

  const onSigterm = () => {
    Deferred.doneUnsafe(shutdownSignal, Exit.succeed('SIGTERM'))
  }
  const onSigint = () => {
    Deferred.doneUnsafe(shutdownSignal, Exit.succeed('SIGINT'))
  }

  // 使用 process.on 配合幂等 Deferred.doneUnsafe，防止摘流/释放窗口内收到二次 SIGTERM 时被默认信号处理器强杀
  process.on('SIGTERM', onSigterm)
  process.on('SIGINT', onSigint)

  try {
    const exit = await Effect.runPromiseExit(runManagedLifecycle(appLayer, shutdownSignal, options))
    if (Exit.isFailure(exit)) {
      writeError(`✗ 应用启动或运行失败：\n${Cause.pretty(exit.cause)}`)
      process.exitCode = 1
    }
  } finally {
    process.off('SIGTERM', onSigterm)
    process.off('SIGINT', onSigint)
  }
}
