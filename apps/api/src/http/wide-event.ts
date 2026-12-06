import { randomUUID } from 'node:crypto'

import { Clock, Context, Effect } from 'effect'
import { type FastifyReply, type FastifyRequest, type HookHandlerDoneFunction } from 'fastify'

import {
  createWideEventCollector,
  type EffectRuntimeLike,
  type WideEventCollector,
  type WideEventSinkShape,
} from '@verluma/runtime'

const SAFE_TRACE_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/

interface RequestWideEvent {
  readonly collector: WideEventCollector
  readonly emit: () => Promise<void> | undefined
  emitted: boolean
}

const requestEvents = new WeakMap<FastifyRequest, RequestWideEvent>()

/** 流式请求可在断连后的收尾完成时主动刷出，和 onResponse 共用同一次输出。 */
export function emitWideEventOnce(
  request: FastifyRequest,
  statusCode: number,
): Promise<void> | undefined {
  const event = requestEvents.get(request)
  if (!event || event.emitted) {
    return undefined
  }
  // 在调用 sink 前占用输出机会，覆盖异步输出还未完成的情况。
  event.emitted = true
  event.collector.set({ statusCode })
  return event.emit()
}

/** 剥离 query string，避免重置密码 token / OAuth code 等敏感查询参数进入结构化日志 */
function sanitizeRequestPath(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?')
  return queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

/** 将偶发异步分支（冷启动懒加载 Context 或开发态异步落盘）桥接到 Fastify 回调钩子，同步热路径零 Promise */
async function finishAsyncHook(
  task: () => Promise<void>,
  finish: HookHandlerDoneFunction,
): Promise<void> {
  try {
    await task()
    finish()
  } catch (err: unknown) {
    finish(toError(err))
  }
}

export interface WideEventHooks {
  /** `onRequest`：注入权威 `X-Trace-Id` 并初始化每请求收集器 */
  readonly onRequest: (
    request: FastifyRequest,
    reply: FastifyReply,
    done: HookHandlerDoneFunction,
  ) => void
  /** `onResponse`：请求结束统一吐出 1 条结构化宽事件 */
  readonly onResponse: (
    request: FastifyRequest,
    reply: FastifyReply,
    done: HookHandlerDoneFunction,
  ) => void
  readonly get: (request: FastifyRequest) => WideEventCollector | undefined
}

/**
 * 宽事件单一出口：关闭 Fastify 默认请求日志后，由这对钩子负责每请求的 trace 与结构化摘要。
 * - 用 `WeakMap` 而非 `request` 装饰器，避免把框架类型扩散到业务层；
 * - 优先复用启动时预解析的 `baseContext` 与其中的 `Clock.Clock` 同步读时间戳（0 Fiber / 0 Promise），
 *   完整兼容测试态 `TestClock` 替换；
 * - 若 `sink.emitSync` 可用（生产态 stdout JSON 或开发态 `pino.destination` 缓冲落盘），`onResponse` 同样零 Fiber 完成。
 */
export function createWideEventHooks(
  sink: WideEventSinkShape,
  effectRuntime?: EffectRuntimeLike,
  preloadedContext?: Context.Context<never>,
): WideEventHooks {
  let cachedContext: Context.Context<never> | undefined =
    preloadedContext ?? (effectRuntime ? undefined : Context.empty())
  let cachedClock: Clock.Clock | undefined = cachedContext
    ? Context.get(cachedContext, Clock.Clock)
    : undefined
  let pendingContextPromise: Promise<Context.Context<never>> | undefined

  const resolveContextOnce = (): Promise<Context.Context<never>> => {
    if (cachedContext) {
      return Promise.resolve(cachedContext)
    }
    pendingContextPromise ??= (
      effectRuntime ? effectRuntime.context() : Promise.resolve(Context.empty())
    ).then((ctx) => {
      cachedContext = ctx
      cachedClock = Context.get(ctx, Clock.Clock)
      return ctx
    })
    return pendingContextPromise
  }

  return {
    onRequest: (request, reply, done) => {
      const incomingTrace = request.headers['x-trace-id']
      const trimmedTrace = typeof incomingTrace === 'string' ? incomingTrace.trim() : ''
      const traceId = SAFE_TRACE_ID_PATTERN.test(trimmedTrace) ? trimmedTrace : randomUUID()
      reply.header('X-Trace-Id', traceId)

      const start = (ctx: Context.Context<never>, clock: Clock.Clock): void => {
        const collector = createWideEventCollector({
          kind: 'http',
          traceId,
          startedAtMs: clock.currentTimeMillisUnsafe(),
          startedAtMonotonicNanos: clock.monotonicTimeNanosUnsafe(),
          method: request.method,
          path: sanitizeRequestPath(request.url),
        })
        requestEvents.set(request, {
          collector,
          emitted: false,
          emit: () => {
            const payload = collector.finalize(
              clock.currentTimeMillisUnsafe(),
              clock.monotonicTimeNanosUnsafe(),
            )
            if (sink.emitSync) {
              sink.emitSync(payload)
              return undefined
            }
            return Effect.runPromiseWith(ctx)(sink.emit(payload))
          },
        })
      }

      if (cachedContext && cachedClock) {
        try {
          start(cachedContext, cachedClock)
        } catch (err: unknown) {
          done(toError(err))
          return
        }
        done()
        return
      }
      void finishAsyncHook(async () => {
        const ctx = await resolveContextOnce()
        start(ctx, Context.get(ctx, Clock.Clock))
      }, done)
    },

    onResponse: (request, reply, done) => {
      try {
        const pending = emitWideEventOnce(request, reply.statusCode)
        if (pending) {
          void finishAsyncHook(() => pending, done)
          return
        }
      } catch (err: unknown) {
        done(toError(err))
        return
      }
      done()
    },

    get: (request) => requestEvents.get(request)?.collector,
  }
}
