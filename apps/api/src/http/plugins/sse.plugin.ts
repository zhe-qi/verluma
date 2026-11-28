import { fastifySSE, type SSEMessage } from '@fastify/sse'
import { Clock, Context, Effect, Exit, Option, Scope, Semaphore } from 'effect'
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'

import { type AuthServiceShape } from '#infra/auth.layer'
import { DbService } from '#infra/db.layer'
import { loadSseAccountState } from '#shared/principal-loader'
import { SseHubService } from '#shared/sse-hub'
import { ERROR_CATALOG } from '@verluma/contract/errors'
import {
  CurrentWideEvent,
  type EffectRuntimeLike,
  type ShutdownControllerShape,
  type WideEventCollector,
} from '@verluma/runtime'

import { toWebHeaders } from '../context.ts'
import { getReplyTraceId, sendHttpError } from '../utils.ts'

export interface SsePluginOptions {
  readonly recheckIntervalMs?: number
  readonly auth: AuthServiceShape
  readonly effectRuntime: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
  readonly trustedOrigins?: readonly string[]
  readonly shutdown?: ShutdownControllerShape
  /** 单连接写缓冲区背压阈值（字节），默认 256 KiB；超限立即踢断慢消费者防 OOM */
  readonly maxWritableLengthBytes?: number
}

/** 心跳间隔：低于常见反代（Nginx/ALB）默认 60s 空闲超时，防止连接被中间层静默掐断 */
const HEARTBEAT_INTERVAL_MS = 15_000
/** 单连接写缓冲区背压默认阈值（256 KiB） */
export const MAX_SSE_WRITABLE_LENGTH_BYTES = 256 * 1024
/** JS 32 位有符号整数定时器上限（2^31 - 1 ms，约 24.85 天），超限需分段接力定时避免立即触发 */
const MAX_SET_TIMEOUT_MS = 2_147_483_647

function parseExpiresAtMs(expiresAt: string): number | null {
  try {
    return Temporal.Instant.from(expiresAt).epochMilliseconds
  } catch {
    const parsed = Date.parse(expiresAt)
    return Number.isFinite(parsed) ? parsed : null
  }
}

function isClientDisconnected(
  sse: NonNullable<FastifyReply['sse']>,
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  return !sse.isConnected || request.raw.destroyed || reply.raw.destroyed || reply.raw.writableEnded
}

/**
 * 作用域 6（`/api/events/stream`）：服务端推送实时通知（异步导出完成等）。
 * - 登记连接后复核 Cookie 会话与 PG 主体状态（已停用/不存在账号拒绝建连）；
 * - 校验单用户/全局连接数上限，防止长连接 DoS；
 * - SSE 帧、心跳、CORS 与断连生命周期统一交由官方 `@fastify/sse`（`sse: 'dual'`）处理；
 * - 鉴权失败/服务不可用/连接超限一律在提交 SSE 头之前返回 JSON 错误信封；
 * - 断连清理绑定 `reply.sse.onClose` + Effect `Scope`，并校验异步鉴权期断连、会话过期定时踢断与慢消费者背压熔断。
 */
export async function ssePlugin(app: FastifyInstance, options: SsePluginOptions): Promise<void> {
  await app.register(fastifySSE, { heartbeatInterval: HEARTBEAT_INTERVAL_MS })
  const baseContext = options.baseContext ?? (await options.effectRuntime.context())
  const maxWritableLengthBytes = Math.max(
    1,
    options.maxWritableLengthBytes ?? MAX_SSE_WRITABLE_LENGTH_BYTES,
  )

  const checkLimit = await Effect.runPromise(Semaphore.make(5))
  const recheckIntervalMs = options.recheckIntervalMs ?? 30_000

  app.get('/api/events/stream', { sse: 'dual' }, async (request, reply) => {
    const traceId = getReplyTraceId(reply)
    if (options.auth.hasCredential && !options.auth.hasCredential(request.headers, 'cookie')) {
      return sendHttpError(reply, {
        status: 401,
        code: 'UNAUTHORIZED',
        message: ERROR_CATALOG.UNAUTHORIZED.message,
        traceId,
      })
    }

    const wideEvent = options.getWideEvent?.(request)
    const requestEffectContext = wideEvent
      ? Context.add(baseContext, CurrentWideEvent, wideEvent)
      : baseContext

    const run = Effect.runPromiseWith(requestEffectContext)
    const headers = toWebHeaders(request)
    const reject = (
      code:
        | 'UNAUTHORIZED'
        | 'ACCOUNT_DISABLED'
        | 'PASSWORD_CHANGE_REQUIRED'
        | 'SERVICE_UNAVAILABLE',
    ) =>
      code === 'SERVICE_UNAVAILABLE'
        ? sendHttpError(reply, { code, status: 503, message: '身份校验服务暂不可用', traceId })
        : sendHttpError(reply, { code, ...ERROR_CATALOG[code], traceId })
    const session = await run(options.auth.getSession(headers), { signal: request.signal })
    if (!session) {
      return reject('UNAUTHORIZED')
    }
    wideEvent?.set({ userId: session.userId })
    const clock = Context.get(baseContext, Clock.Clock)
    const initialExpiry = parseExpiresAtMs(session.expiresAt)
    const deviceGrantExpiresAt = session.deviceGrantExpiresAt ?? Number.POSITIVE_INFINITY
    if (
      initialExpiry === null ||
      Math.min(initialExpiry, deviceGrantExpiresAt) <= clock.currentTimeMillisUnsafe()
    ) {
      return reject('UNAUTHORIZED')
    }
    let expiresAtMs = initialExpiry
    const effectiveExpiry = () => Math.min(expiresAtMs, deviceGrantExpiresAt)
    const maybeDb = Context.getOption(baseContext, DbService)
    if (Option.isNone(maybeDb)) {
      return reject('SERVICE_UNAVAILABLE')
    }
    const verify = Effect.gen(function* () {
      const current = yield* options.auth.getSession(headers)
      if (
        !current ||
        current.userId !== session.userId ||
        current.sessionId !== session.sessionId
      ) {
        return 'UNAUTHORIZED' as const
      }
      const expiry = parseExpiresAtMs(current.expiresAt)
      if (expiry === null) {
        return 'UNAUTHORIZED' as const
      }
      expiresAtMs = Math.min(expiresAtMs, expiry)
      const account = yield* loadSseAccountState(session.userId).pipe(
        Effect.provideService(DbService, maybeDb.value),
      )
      if (!account || expiresAtMs <= (yield* Clock.currentTimeMillis)) {
        return 'UNAUTHORIZED' as const
      }
      if (account.status === 'disabled') {
        return 'ACCOUNT_DISABLED' as const
      }
      if (account.mustChangePassword) {
        return 'PASSWORD_CHANGE_REQUIRED' as const
      }
      return null
    }).pipe(checkLimit.withPermits(1))

    const maybeSseHub = Context.getOption(baseContext, SseHubService)
    if (Option.isNone(maybeSseHub)) {
      return sendHttpError(reply, {
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: '实时通知中心尚未启用',
        traceId,
      })
    }

    // `sse: 'dual'` 下非 `text/event-stream` 客户端不会拿到 `reply.sse`，此处显式拒绝而非空指针崩溃
    const sse = reply.sse as FastifyReply['sse'] | null | undefined
    if (!sse) {
      return sendHttpError(reply, {
        status: 400,
        code: 'BAD_REQUEST',
        message: '该端点仅支持 text/event-stream 长连接',
        traceId,
      })
    }

    // 异步鉴权期间客户端若已断开，`@fastify/sse` 不会补调后续注册的 onClose，必须在建连订阅前拦截
    if (isClientDisconnected(sse, request, reply)) {
      sse.close()
      return
    }

    // 用 Effect Scope 统一托管订阅、会话过期定时器与停机注销：幂等关闭，且对已关闭 Scope 注册的 finalizer 会立即执行
    const connScope = Scope.makeUnsafe()
    const connection = { cleanedUp: false, verified: false, revoked: false }
    let recheckVersion = 0
    let connected = false
    let checking = false
    let recheckTimer: ReturnType<typeof setTimeout> | undefined
    const lifetime = new AbortController()
    const signal = AbortSignal.any([request.signal, lifetime.signal])
    let expiredHandled = false
    let expirationTimer: ReturnType<typeof setTimeout> | undefined
    let expirationCancelled = false

    const clearExpirationTimer = () => {
      expirationCancelled = true
      if (expirationTimer !== undefined) {
        clearTimeout(expirationTimer)
        expirationTimer = undefined
      }
    }

    const cleanup = () => {
      if (connection.cleanedUp) {
        return
      }
      connection.cleanedUp = true
      connection.verified = false
      lifetime.abort()
      clearTimeout(recheckTimer)
      clearExpirationTimer()
      void Effect.runPromise(Scope.close(connScope, Exit.void)).catch(() => undefined)
    }

    const closeConnection = () => {
      sse.close()
    }

    const dropSlowConnection = () => {
      cleanup()
      closeConnection()
      if (!reply.raw.destroyed) {
        reply.raw.destroy()
      }
    }

    const expireConnection = () => {
      if (expiredHandled) {
        return
      }
      expiredHandled = true
      if (isClientDisconnected(sse, request, reply)) {
        cleanup()
        return
      }
      // 设备短效凭证到期时让 EventSource 重连，浏览器会在新请求上续签。
      if (deviceGrantExpiresAt < expiresAtMs) {
        cleanup()
        closeConnection()
        return
      }
      if (reply.raw.writableLength >= maxWritableLengthBytes) {
        dropSlowConnection()
        return
      }
      void sse
        .send({ event: 'revoked', data: { reason: 'session_expired' } })
        .catch(() => undefined)
        .finally(() => {
          cleanup()
          closeConnection()
        })
    }

    const scheduleExpirationCheck = () => {
      if (expirationCancelled || connection.cleanedUp) {
        return
      }
      const remainingMs = effectiveExpiry() - clock.currentTimeMillisUnsafe()
      if (remainingMs <= 0) {
        expireConnection()
        return
      }
      const delayMs = Math.min(remainingMs, MAX_SET_TIMEOUT_MS)
      expirationTimer = setTimeout(() => {
        expirationTimer = undefined
        if (expirationCancelled || connection.cleanedUp) {
          return
        }
        if (clock.currentTimeMillisUnsafe() >= effectiveExpiry()) {
          expireConnection()
          return
        }
        scheduleExpirationCheck()
      }, delayMs)
      expirationTimer.unref()
    }

    const safeSend = (message: SSEMessage) => {
      if (isClientDisconnected(sse, request, reply)) {
        cleanup()
        return
      }
      if (clock.currentTimeMillisUnsafe() >= effectiveExpiry()) {
        expireConnection()
        return
      }
      if (reply.raw.writableLength >= maxWritableLengthBytes) {
        dropSlowConnection()
        return
      }
      void sse.send(message).then(
        () => {
          if (isClientDisconnected(sse, request, reply)) {
            cleanup()
            closeConnection()
          }
        },
        () => {
          cleanup()
          closeConnection()
        },
      )
    }

    // 先绑定断连回调再订阅 Hub，避免订阅后到注册前窗口断连引发配额泄漏
    sse.onClose(cleanup)
    if (isClientDisconnected(sse, request, reply)) {
      cleanup()
      closeConnection()
      return
    }

    const revoke = () => {
      connection.revoked = true
      connection.verified = false
      lifetime.abort()
      if (connected && !connection.cleanedUp) {
        safeSend({ event: 'revoked', data: { reason: 'session_revoked' } })
        cleanup()
        closeConnection()
      }
    }

    // 复核期间丢弃业务帧。若复核过程中补订，旧查询可能早于漏收的撤权提交，必须再查一次。
    const recheck = async () => {
      checking = true
      connection.verified = false
      clearTimeout(recheckTimer)
      let checkedVersion: number
      do {
        checkedVersion = recheckVersion
        // oxlint-disable-next-line no-await-in-loop
        const failure = await run(verify, { signal }).catch(() => 'SERVICE_UNAVAILABLE' as const)
        if (connection.revoked || connection.cleanedUp || failure) {
          checking = false
          return connection.revoked || connection.cleanedUp ? ('UNAUTHORIZED' as const) : failure
        }
      } while (checkedVersion !== recheckVersion)
      checking = false
      connection.verified = true
      recheckTimer = setTimeout(requestRecheck, recheckIntervalMs)
      recheckTimer.unref()
      return null
    }

    function requestRecheck() {
      connection.verified = false
      recheckVersion += 1
      if (connected && !checking && !connection.cleanedUp) {
        void recheck().then((failure) => {
          if (clock.currentTimeMillisUnsafe() >= effectiveExpiry()) {
            expireConnection()
          } else if (failure) {
            revoke()
          } else if (!connection.cleanedUp) {
            clearTimeout(expirationTimer)
            scheduleExpirationCheck()
          }
        })
      }
    }

    const unsubscribe = maybeSseHub.value.subscribe(
      session.userId,
      (message) => {
        if (connected && connection.verified && !connection.cleanedUp) {
          safeSend(message)
        }
      },
      { sessionId: session.sessionId, onDisconnect: revoke, onRecheck: requestRecheck },
    )
    if (!unsubscribe) {
      cleanup()
      return sendHttpError(reply, {
        status: 429,
        code: 'RATE_LIMITED',
        message: '实时通知连接数已达上限，请关闭多余标签页后重试',
        traceId,
      })
    }

    if (isClientDisconnected(sse, request, reply)) {
      unsubscribe()
      cleanup()
      closeConnection()
      return
    }

    await Effect.runPromise(
      Scope.provide(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => unsubscribe()))
          yield* Effect.addFinalizer(() => Effect.sync(clearExpirationTimer))
          if (options.shutdown) {
            yield* options.shutdown.registerSseCloseScoped((directive) => {
              if (connected) {
                safeSend({
                  retry: directive.retryMs,
                  event: directive.event,
                  data: { reason: directive.reason },
                })
              }
              cleanup()
              closeConnection()
            })
          }
        }),
        connScope,
      ),
    )

    if (isClientDisconnected(sse, request, reply)) {
      cleanup()
      closeConnection()
      return
    }

    const failure = await recheck()
    if (failure || connection.revoked || !connection.verified || connection.cleanedUp) {
      cleanup()
      if (!isClientDisconnected(sse, request, reply)) {
        return reject(failure ?? 'UNAUTHORIZED')
      }
      return
    }
    connected = true
    sse.keepAlive()
    scheduleExpirationCheck()

    const connectedSent = await sse
      .send({ event: 'connected', data: { userId: session.userId } })
      .then(
        () => true,
        () => false,
      )
    if (!connectedSent || isClientDisconnected(sse, request, reply)) {
      cleanup()
      closeConnection()
    }
  })
}
