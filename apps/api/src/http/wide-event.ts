import { randomUUID } from 'node:crypto'

import { Cause, Clock, Context, Effect, Exit } from 'effect'
import { type FastifyReply, type FastifyRequest, type HookHandlerDoneFunction } from 'fastify'

import {
  createWideEventCollector,
  type EffectRuntimeLike,
  type WideEventCollector,
  type WideEventSinkShape,
} from '@verluma/runtime'

import { emitDevDetail } from './dev-detail.ts'
import { endRequestSpan, startRequestSpan } from './request-span.ts'

const SAFE_TRACE_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/

interface RequestWideEvent {
  readonly collector: WideEventCollector
  readonly emit: () => Promise<void> | undefined
  emitted: boolean
  deferDisconnect: boolean
  connectionTimedOut?: boolean
}

const requestEvents = new WeakMap<FastifyRequest, RequestWideEvent>()

/** AI 流在断连后还会补写终态和用量，由流式收尾负责输出完整事件。 */
export function deferWideEventOnDisconnect(request: FastifyRequest): void {
  const event = requestEvents.get(request)
  if (event) {
    event.deferDisconnect = true
  }
}

/** 流式请求可在断连后的收尾完成时主动刷出，和 onResponse 共用同一次输出。 */
export function emitWideEventOnce(
  request: FastifyRequest,
  statusCode?: number,
): Promise<void> | undefined {
  const event = requestEvents.get(request)
  if (!event || event.emitted) {
    return undefined
  }
  // 在调用 sink 前占用输出机会，覆盖异步输出还未完成的情况。
  event.emitted = true
  if (statusCode !== undefined) {
    event.collector.set({ statusCode })
  }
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

function runSyncHook(fn: () => void, done: HookHandlerDoneFunction): void {
  try {
    fn()
  } catch (err: unknown) {
    done(toError(err))
  }
}

function runHookEffect<A, E>(effect: Effect.Effect<A, E>, done: HookHandlerDoneFunction): void {
  Effect.runCallback(effect, {
    onExit: Exit.match({
      onSuccess: () => done(),
      onFailure: (cause) => done(toError(Cause.squash(cause))),
    }),
  })
}

function resolveTraceId(request: FastifyRequest): string {
  const incomingTrace = request.headers['x-trace-id']
  const trimmedTrace = typeof incomingTrace === 'string' ? incomingTrace.trim() : ''
  return SAFE_TRACE_ID_PATTERN.test(trimmedTrace) ? trimmedTrace : randomUUID()
}

function attachRequestEvent(
  request: FastifyRequest,
  reply: FastifyReply,
  traceId: string,
  ctx: Context.Context<never>,
  sink: WideEventSinkShape,
  trusted: boolean,
): void {
  const clock = Context.get(ctx, Clock.Clock)
  // Fastify 默认请求计数器在热重启后复用，无法在整个开发会话内定位单次请求。
  const requestId = randomUUID()
  const tracing = startRequestSpan(ctx, request, requestId, trusted)
  const collector = createWideEventCollector({
    requestId,
    parentSpan: tracing?.parentSpan,
    route: request.routeOptions.url,
    kind: 'http',
    traceId,
    startedAtMs: clock.currentTimeMillisUnsafe(),
    startedAtMonotonicNanos: clock.monotonicTimeNanosUnsafe(),
    method: request.method,
    path: sanitizeRequestPath(request.url),
  })
  const event: RequestWideEvent = {
    collector,
    emitted: false,
    deferDisconnect: false,
    emit: () => {
      const payload = collector.finalize(
        clock.currentTimeMillisUnsafe(),
        clock.monotonicTimeNanosUnsafe(),
      )
      if (tracing) {
        endRequestSpan(tracing.span, payload, clock)
      }
      emitDevDetail(request, reply, requestId, collector)
      if (sink.emitSync) {
        sink.emitSync(payload)
        return undefined
      }
      return Effect.runPromiseWith(ctx)(sink.emit(payload))
    },
  }
  requestEvents.set(request, event)

  const response = reply.raw
  const reportFailure = (err: unknown) => {
    request.log.error({ err }, '断连宽事件输出失败')
  }
  const onClose = () => {
    if (response.writableFinished || event.emitted) {
      return
    }
    if (!event.connectionTimedOut) {
      collector.addField('clientAborted', true)
    }
    if (event.deferDisconnect) {
      return
    }
    try {
      // 未发送响应头时，raw.statusCode 仍可能是 Node 的默认 200。
      const pending = emitWideEventOnce(
        request,
        response.headersSent ? response.statusCode : undefined,
      )
      void pending?.catch(reportFailure)
    } catch (error) {
      reportFailure(error)
    }
  }
  if (response.destroyed) {
    onClose()
  } else {
    response.once('close', onClose)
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
  readonly onTimeout: (
    request: FastifyRequest,
    reply: FastifyReply,
    done: HookHandlerDoneFunction,
  ) => void
  readonly get: (request: FastifyRequest) => WideEventCollector | undefined
}

/**
 * 宽事件单一出口：关闭 Fastify 默认请求日志后，统一记录每个请求的 trace 与结构化摘要。
 * - 用 `WeakMap` 而非 `request` 装饰器，避免把框架类型扩散到业务层；
 * - 优先复用启动时预解析的 `baseContext` 与其中的 `Clock.Clock` 同步读时间戳（0 Fiber / 0 Promise），
 *   完整兼容测试态 `TestClock` 替换；
 * - 若 `sink.emitSync` 可用（生产态 stdout JSON 或开发态 `pino.destination` 缓冲落盘），`onResponse` 同样零 Fiber 完成。
 */
export function createWideEventHooks(
  sink: WideEventSinkShape,
  effectRuntime?: EffectRuntimeLike,
  preloadedContext?: Context.Context<never>,
  trustTraceparent = false,
): WideEventHooks {
  let cachedContext: Context.Context<never> | undefined =
    preloadedContext ?? (effectRuntime ? undefined : Context.empty())

  // 冷启动未预加载 Context 时，用 Effect.cached 保证并发首请求仅解析一次并回填同步快路径。
  const resolveContextOnce: Effect.Effect<Context.Context<never>> = effectRuntime
    ? Effect.runSync(
        Effect.cached(
          Effect.promise(() => effectRuntime.context()).pipe(
            Effect.tap((ctx) =>
              Effect.sync(() => {
                cachedContext = ctx
              }),
            ),
          ),
        ),
      )
    : Effect.succeed(Context.empty())

  return {
    onRequest: (request, reply, done) => {
      const traceId = resolveTraceId(request)
      reply.header('X-Trace-Id', traceId)

      if (cachedContext) {
        const ctx = cachedContext
        runSyncHook(() => {
          attachRequestEvent(request, reply, traceId, ctx, sink, trustTraceparent)
          done()
        }, done)
        return
      }

      runHookEffect(
        resolveContextOnce.pipe(
          Effect.flatMap((ctx) =>
            Effect.sync(() => {
              attachRequestEvent(request, reply, traceId, ctx, sink, trustTraceparent)
            }),
          ),
        ),
        done,
      )
    },

    onResponse: (request, reply, done) => {
      runSyncHook(() => {
        const pending = emitWideEventOnce(request, reply.statusCode)
        if (pending) {
          runHookEffect(
            Effect.promise(() => pending),
            done,
          )
          return
        }
        done()
      }, done)
    },

    onTimeout: (request, _reply, done) => {
      const event = requestEvents.get(request)
      if (event) {
        event.connectionTimedOut = true
        event.collector.addField('connectionTimedOut', true)
      }
      done()
    },

    get: (request) => requestEvents.get(request)?.collector,
  }
}
