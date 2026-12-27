import { type ServerResponse } from 'node:http'
import { createConnection } from 'node:net'

import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Context, Duration, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AuthService, type AuthSessionRecord } from '#infra/auth.layer'
import { RedisService } from '#infra/redis.layer'
import { appError } from '#shared/errors'
import { SseHubService } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { seedDatabase } from '@verluma/db/seed'

import { MAX_SSE_WRITABLE_LENGTH_BYTES, ssePlugin } from './sse.plugin.ts'

const ADMIN_USER_ID = '0195b4e2-0000-7000-8000-000000000201'
const BASE_NOW_MS = 1_795_800_000_000

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error(`等待条件成立超时（>${timeoutMs}ms）`)
    }
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (buffer: string) => boolean,
  decoder: TextDecoder,
  prefix = '',
): Promise<string> {
  const { value, done } = await reader.read()
  if (done) {
    return prefix
  }
  const buffer = prefix + decoder.decode(value, { stream: true })
  if (predicate(buffer)) {
    return buffer
  }
  return readSseUntil(reader, predicate, decoder, buffer)
}

function makeFixedClock(getNowMs: () => number): Clock.Clock {
  return {
    currentTimeMillisUnsafe: getNowMs,
    currentTimeMillis: Effect.sync(getNowMs),
    monotonicTimeNanosUnsafe: () => BigInt(getNowMs()) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(getNowMs()) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(getNowMs()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(getNowMs()) * 1_000_000n),
    sleep: (duration) =>
      Effect.promise(
        () => new Promise((resolve) => setTimeout(resolve, Duration.toMillis(duration))),
      ),
  }
}

describe('http/plugins/sse.plugin（异步鉴权断连回收、会话到期踢断与慢消费者背压熔断）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  async function buildSseTestServer(options: {
    readonly getSession: AuthService['Service']['getSession']
    readonly getNowMs?: () => number
    readonly recheckIntervalMs?: number
    readonly onSubscribe?: (onSubscribed: () => void) => void
    readonly maxPerUser?: number
    readonly maxWritableLengthBytes?: number
    readonly onRawReply?: (raw: ServerResponse) => void
  }) {
    const getNowMs = options.getNowMs ?? (() => BASE_NOW_MS)
    const hubLayer = SseHubService.layer({
      subscribeBroadcast: options.onSubscribe !== undefined,
      maxPerUser: options.maxPerUser ?? 5,
    })
    const redisLayer = Layer.effect(
      RedisService,
      Effect.gen(function* () {
        const redis = yield* RedisService
        return RedisService.of({
          ...redis,
          subscribeScoped: (channel, onMessage, onSubscribed) => {
            if (onSubscribed) {
              options.onSubscribe?.(onSubscribed)
            }
            return redis.subscribeScoped(channel, onMessage)
          },
        })
      }),
    ).pipe(Layer.provide(redisLayerStub()))
    const runtimeLayer = Layer.mergeAll(
      harness.dbLayer,
      hubLayer.pipe(Layer.provide(redisLayer)),
      Layer.succeed(Clock.Clock, makeFixedClock(getNowMs)),
    )
    const runtime = ManagedRuntime.make(runtimeLayer)
    const baseContext = await runtime.context()
    const hub = Context.get(baseContext, SseHubService)

    const auth = AuthService.of({
      handler: async () => new Response('ok'),
      getSession: (headers) => options.getSession(headers),
      getSessionBearerOnly: (headers) => options.getSession(headers),
      hasCredential: (headers) => typeof headers.cookie === 'string' && headers.cookie.length > 0,
    })

    const app = Fastify()
    if (options.onRawReply) {
      const onRawReply = options.onRawReply
      app.addHook('onRequest', async (_request, reply) => {
        onRawReply(reply.raw)
      })
    }
    await app.register(ssePlugin, {
      auth,
      effectRuntime: runtime,
      baseContext,
      ...(options.recheckIntervalMs !== undefined
        ? { recheckIntervalMs: options.recheckIntervalMs }
        : {}),
      ...(options.maxWritableLengthBytes !== undefined
        ? { maxWritableLengthBytes: options.maxWritableLengthBytes }
        : {}),
    })

    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (typeof address !== 'object' || address === null) {
      throw new Error('SSE 测试服务器未返回监听地址')
    }

    return {
      port: address.port,
      hub,
      close: async () => {
        await app.close()
        await runtime.dispose()
      },
    }
  }

  const session: AuthSessionRecord = {
    sessionId: 'sess-check',
    userId: ADMIN_USER_ID,
    email: 'admin@verluma.dev',
    name: '系统超管',
    expiresAt: Temporal.Instant.fromEpochMilliseconds(BASE_NOW_MS + 60_000).toString(),
  }

  const openStream = (port: number, signal: AbortSignal) =>
    fetch(`http://127.0.0.1:${port}/api/events/stream`, {
      signal,
      headers: { accept: 'text/event-stream', cookie: 'better-auth.session_token=check' },
    })

  it.each([1, 2])('建连时第 %i 次读取会话失败，返回 503 且不占用连接配额', async (attempt) => {
    let reads = 0
    const server = await buildSseTestServer({
      getSession: () =>
        ++reads === attempt ? appError('INTERNAL_SERVER_ERROR') : Effect.succeed(session),
    })
    try {
      const response = await openStream(server.port, AbortSignal.timeout(3_000))
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      expect(server.hub.getStats().totalConnections).toBe(0)
    } finally {
      await server.close()
    }
  })

  it('直接关闭 Fastify 时结束活跃流并释放配额，无需等待客户端断开', async () => {
    const server = await buildSseTestServer({ getSession: () => Effect.succeed(session) })
    const signal = AbortSignal.timeout(3_000)
    try {
      const response = await openStream(server.port, signal)
      expect(response.status).toBe(200)
      expect(server.hub.getStats().totalConnections).toBe(1)
    } finally {
      await server.close()
    }
    expect(signal.aborted).toBe(false)
    expect(server.hub.getStats().totalConnections).toBe(0)
  })

  it('首次会话快照返回前已撤权且广播早于登记，登记后权威复核返回 401', async () => {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let valid = true
    const server = await buildSseTestServer({
      getSession: () =>
        Effect.promise(async () => {
          const snapshot = valid ? session : null
          started.resolve()
          await resume.promise
          return snapshot
        }),
    })
    const controller = new AbortController()
    try {
      const pending = openStream(server.port, controller.signal)
      await started.promise
      valid = false
      await Effect.runPromise(server.hub.disconnectSession(session.sessionId))
      resume.resolve()
      const res = await pending
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ code: 'UNAUTHORIZED' })
      expect(server.hub.getStats().totalConnections).toBe(0)
    } finally {
      resume.resolve()
      controller.abort()
      await server.close()
    }
  })

  it('已登记但复核未完成时收到业务事件和撤权，旧快照不能激活连接', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let reads = 0
    const server = await buildSseTestServer({
      getSession: () =>
        Effect.promise(async () => {
          if (++reads === 2) {
            entered.resolve()
            await release.promise
          }
          return session
        }),
    })
    const controller = new AbortController()
    try {
      const pending = openStream(server.port, controller.signal)
      await entered.promise
      expect(server.hub.getStats().totalConnections).toBe(1)
      await Effect.runPromise(server.hub.publishAll({ event: 'pending.data', data: {} }))
      await Effect.runPromise(server.hub.disconnectSession(session.sessionId))
      release.resolve()
      const res = await pending
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ code: 'UNAUTHORIZED' })
      expect(server.hub.getStats().totalConnections).toBe(0)
    } finally {
      release.resolve()
      controller.abort()
      await server.close()
    }
  })

  it.each(['周期', '补订'] as const)(
    '%s复核覆盖漏收撤权，复核期间屏蔽存量连接的业务帧',
    async (trigger) => {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let reads = 0
      let onSubscribed: (() => void) | undefined
      let valid = true
      const server = await buildSseTestServer({
        recheckIntervalMs: trigger === '周期' ? 100 : 60_000,
        onSubscribe: (callback) => {
          onSubscribed = callback
        },
        getSession: () =>
          Effect.promise(async () => {
            if (++reads >= 3) {
              entered.resolve()
              await release.promise
            }
            return valid ? session : null
          }),
      })
      const controller = new AbortController()
      try {
        const res = await openStream(server.port, controller.signal)
        const reader = res.body!.getReader()
        const decoder = new TextDecoder()
        await readSseUntil(reader, (buffer) => buffer.includes('event: connected'), decoder)
        valid = false
        expect(onSubscribed).toBeTypeOf('function')
        if (trigger === '补订') {
          onSubscribed!()
        }
        await entered.promise
        await Effect.runPromise(server.hub.publishAll({ event: 'private.data', data: {} }))
        release.resolve()
        const frames = await readSseUntil(reader, () => false, decoder)
        expect(frames).not.toContain('private.data')
        expect(frames).toContain('event: revoked')
        expect(server.hub.getStats().totalConnections).toBe(0)
      } finally {
        release.resolve()
        controller.abort()
        await server.close()
      }
    },
  )

  it('复核暂时不可用时关闭流并允许重新连接', async () => {
    let fail = false
    let recheck: (() => void) | undefined
    const server = await buildSseTestServer({
      onSubscribe: (callback) => {
        recheck = callback
      },
      getSession: () => (fail ? Effect.die(new Error('模拟暂时不可用')) : Effect.succeed(session)),
    })
    const controller = new AbortController()
    try {
      const res = await openStream(server.port, controller.signal)
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      await readSseUntil(reader, (buffer) => buffer.includes('event: connected'), decoder)
      fail = true
      recheck!()
      expect(await readSseUntil(reader, () => false, decoder)).not.toContain('event: revoked')
      fail = false
      expect((await openStream(server.port, controller.signal)).status).toBe(200)
    } finally {
      controller.abort()
      await server.close()
    }
  })

  it('补订发生在复核读取旧快照期间，再次复核前不能恢复投递', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let reads = 0
    let onSubscribed: (() => void) | undefined
    let valid = true
    const server = await buildSseTestServer({
      onSubscribe: (callback) => {
        onSubscribed = callback
      },
      getSession: () =>
        Effect.promise(async () => {
          const snapshot = valid ? session : null
          if (++reads === 3) {
            entered.resolve()
            await release.promise
          }
          return snapshot
        }),
    })
    const controller = new AbortController()
    try {
      const res = await openStream(server.port, controller.signal)
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      await readSseUntil(reader, (buffer) => buffer.includes('event: connected'), decoder)
      onSubscribed!()
      await entered.promise
      valid = false
      onSubscribed!()
      release.resolve()
      const frames = await readSseUntil(reader, () => false, decoder)
      expect(reads).toBe(4)
      expect(frames).toContain('event: revoked')
      expect(server.hub.getStats().totalConnections).toBe(0)
    } finally {
      release.resolve()
      controller.abort()
      await server.close()
    }
  })

  it('客户端在异步 authCheck 期间断连时不泄漏 Hub 配额，连续 6 次断连后仍可正常建连不触发 429', async () => {
    let releaseAuthGate: (() => void) | undefined
    const authGate = new Promise<void>((resolve) => {
      releaseAuthGate = resolve
    })
    let authStartedCount = 0
    let authFinishedCount = 0

    const server = await buildSseTestServer({
      maxPerUser: 5,
      getNowMs: () => BASE_NOW_MS,
      getSession: () =>
        Effect.promise(async () => {
          authStartedCount += 1
          await authGate
          authFinishedCount += 1
          return {
            sessionId: 'sess-pending',
            userId: ADMIN_USER_ID,
            email: 'admin@verluma.dev',
            name: '系统超管',
            expiresAt: Temporal.Instant.fromEpochMilliseconds(BASE_NOW_MS + 60_000).toString(),
          }
        }),
    })

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      // 发起 6 次超过 maxPerUser(5) 的并发请求，在异步 authCheck 仍未完成时全部主动断连
      const pendingRequests = Array.from({ length: 6 }, () => {
        const controller = new AbortController()
        const responsePromise = fetch(`http://127.0.0.1:${server.port}/api/events/stream`, {
          headers: {
            accept: 'text/event-stream',
            cookie: 'better-auth.session_token=pending-abort',
          },
          signal: controller.signal,
        })
        return { controller, responsePromise }
      })

      const responses = Promise.allSettled(pendingRequests.map((item) => item.responsePromise))
      await waitUntil(() => authStartedCount === 6)

      for (const item of pendingRequests) {
        item.controller.abort()
      }
      // 留出微小窗口确保服务端 socket 已收到客户端断连事件，再放行 authCheck
      await new Promise((resolve) => setTimeout(resolve, 40))
      releaseAuthGate?.()

      for (const response of await responses) {
        expect(response).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
      }
      await waitUntil(() => authFinishedCount === 6)
      await new Promise((resolve) => setTimeout(resolve, 30))

      // 核心断言：6 次异步鉴权期间断连全部回收，Hub 配额必须为 0
      expect(server.hub.getStats().totalConnections).toBe(0)

      // 同一用户再次正常建连必须返回 200 connected，绝不出现永久 429
      const okRes = await fetch(`http://127.0.0.1:${server.port}/api/events/stream`, {
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=ok-after-aborts',
        },
      })
      expect(okRes.status).toBe(200)
      if (!okRes.body) {
        throw new Error('SSE 响应缺少 body')
      }
      reader = okRes.body.getReader()
      const connected = await readSseUntil(
        reader,
        (buf) => buf.includes('event: connected'),
        new TextDecoder(),
      )
      expect(connected).toContain('event: connected')
      expect(server.hub.getStats().totalConnections).toBe(1)
    } finally {
      if (reader) {
        // oxlint-disable-next-line verluma/no-empty-catch -- 即使读取器已断开，也要继续关闭测试服务器。
        await reader.cancel().catch(() => undefined)
      }
      await server.close()
    }
  })

  it('设备短效凭证到期后关闭 SSE 并回收配额，不发送会话撤销事件', async () => {
    let now = BASE_NOW_MS
    const server = await buildSseTestServer({
      getNowMs: () => now,
      getSession: () => Effect.succeed({ ...session, deviceGrantExpiresAt: BASE_NOW_MS + 150 }),
    })
    const controller = new AbortController()
    try {
      const res = await openStream(server.port, controller.signal)
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      const connected = await readSseUntil(
        reader,
        (text) => text.includes('event: connected'),
        decoder,
      )
      expect(connected).toContain('event: connected')

      now = BASE_NOW_MS + 200
      const events = await readSseUntil(reader, () => false, decoder, connected)
      expect(events).not.toContain('event: revoked')
      await waitUntil(() => server.hub.getStats().totalConnections === 0)
    } finally {
      controller.abort()
      await server.close()
    }
  })

  it('根据 session.expiresAt 自动到期踢断并回收配额，且超 32 位上限的远期会话不会误踢', async () => {
    let simulatedNowMs = BASE_NOW_MS
    let nextExpiresOffsetMs = 150
    const server = await buildSseTestServer({
      getNowMs: () => simulatedNowMs,
      getSession: () =>
        Effect.succeed({
          sessionId: 'sess-expiry-probe',
          userId: ADMIN_USER_ID,
          email: 'admin@verluma.dev',
          name: '系统超管',
          expiresAt: Temporal.Instant.fromEpochMilliseconds(
            BASE_NOW_MS + nextExpiresOffsetMs,
          ).toString(),
        }),
    })

    let longReader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      // 1. 已过期会话直接拒绝建连（401）
      nextExpiresOffsetMs = -1_000
      const expiredRes = await fetch(`http://127.0.0.1:${server.port}/api/events/stream`, {
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=already-expired',
        },
      })
      expect(expiredRes.status).toBe(401)
      expect(server.hub.getStats().totalConnections).toBe(0)

      // 2. 150ms 后到期的会话：建连成功 -> 到期推进时钟后自动推送 revoked(session_expired) 并关闭流
      nextExpiresOffsetMs = 150
      const shortRes = await fetch(`http://127.0.0.1:${server.port}/api/events/stream`, {
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=short-lived',
        },
      })
      expect(shortRes.status).toBe(200)
      if (!shortRes.body) {
        throw new Error('短会话 SSE 响应缺少 body')
      }
      const shortReader = shortRes.body.getReader()
      const decoder = new TextDecoder()

      const initial = await readSseUntil(
        shortReader,
        (buf) => buf.includes('event: connected'),
        decoder,
      )
      expect(initial).toContain('event: connected')
      expect(server.hub.getStats().totalConnections).toBe(1)

      // 让定时器在 150ms 到期回调时观测到时钟已越过 expiresAt
      simulatedNowMs = BASE_NOW_MS + 200
      const drained = await readSseUntil(shortReader, () => false, decoder, initial)
      expect(drained).toContain('event: revoked')
      expect(drained).toContain('session_expired')
      await waitUntil(() => server.hub.getStats().totalConnections === 0)

      // 3. 超过 JS 32 位定时器上限（> 2^31 - 1 ms，如 30 天）的会话不得溢出立即触发踢断
      simulatedNowMs = BASE_NOW_MS
      nextExpiresOffsetMs = 30 * 24 * 60 * 60 * 1_000
      const longRes = await fetch(`http://127.0.0.1:${server.port}/api/events/stream`, {
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=long-lived-30d',
        },
      })
      expect(longRes.status).toBe(200)
      if (!longRes.body) {
        throw new Error('远期会话 SSE 响应缺少 body')
      }
      longReader = longRes.body.getReader()
      const longConnected = await readSseUntil(
        longReader,
        (buf) => buf.includes('event: connected'),
        decoder,
      )
      expect(longConnected).toContain('event: connected')

      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(server.hub.getStats().totalConnections).toBe(1)
    } finally {
      if (longReader) {
        // oxlint-disable-next-line verluma/no-empty-catch -- 即使读取器已断开，也要继续关闭测试服务器。
        await longReader.cancel().catch(() => undefined)
      }
      await server.close()
    }
  })

  it('慢消费者积压超过写缓冲阈值（256 KiB）时主动断开连接并释放 Hub 配额防 OOM', async () => {
    let capturedRawReply: ServerResponse | undefined
    const server = await buildSseTestServer({
      getNowMs: () => BASE_NOW_MS,
      maxWritableLengthBytes: MAX_SSE_WRITABLE_LENGTH_BYTES,
      onRawReply: (raw) => {
        capturedRawReply = raw
      },
      getSession: () =>
        Effect.succeed({
          sessionId: 'sess-slow-consumer',
          userId: ADMIN_USER_ID,
          email: 'admin@verluma.dev',
          name: '系统超管',
          expiresAt: Temporal.Instant.fromEpochMilliseconds(BASE_NOW_MS + 60_000).toString(),
        }),
    })

    const socket = createConnection({ host: '127.0.0.1', port: server.port })
    const socketState = { closed: false }
    socket.on('close', () => {
      socketState.closed = true
    })

    try {
      let handshakeBuffer = ''
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject)
        socket.on('data', (chunk) => {
          handshakeBuffer += chunk.toString('utf8')
          if (handshakeBuffer.includes('event: connected')) {
            resolve()
          }
        })
        socket.write(
          [
            'GET /api/events/stream HTTP/1.1',
            `Host: 127.0.0.1:${server.port}`,
            'Accept: text/event-stream',
            'Cookie: better-auth.session_token=slow-consumer',
            '',
            '',
          ].join('\r\n'),
        )
      })

      expect(server.hub.getStats().totalConnections).toBe(1)
      if (!capturedRawReply) {
        throw new Error('未捕获到 SSE raw ServerResponse')
      }

      // 通过 cork() 模拟慢消费者 TCP 写缓冲无法排空，使 reply.raw.writableLength 真实积压超过 256 KiB
      socket.pause()
      capturedRawReply.cork()

      const bigChunk = 'x'.repeat(64 * 1024)
      for (let i = 0; i < 8; i += 1) {
        if (socketState.closed || server.hub.getStats().totalConnections === 0) {
          break
        }
        // oxlint-disable-next-line no-await-in-loop
        await Effect.runPromise(
          server.hub.publish(ADMIN_USER_ID, {
            event: 'export.progress',
            data: { seq: i, padding: bigChunk },
          }),
        )
      }

      await waitUntil(
        () => server.hub.getStats().totalConnections === 0 && capturedRawReply!.destroyed,
      )
      // 恢复客户端读流以接收服务端发出的 FIN/RST 并触发 client socket close
      socket.resume()
      await waitUntil(() => socketState.closed)
      expect(server.hub.getStats().totalConnections).toBe(0)
      expect(capturedRawReply.destroyed).toBe(true)
      expect(socketState.closed).toBe(true)
    } finally {
      socket.destroy()
      await server.close()
    }
  })

  it('首帧 sse.send 失败或期间断连时主动 cleanup 并关闭连接，不泄漏 Hub 配额', async () => {
    let injectedFailure = false
    const server = await buildSseTestServer({
      getNowMs: () => BASE_NOW_MS,
      onRawReply: (raw) => {
        const originalWrite = raw.write.bind(raw)
        raw.write = ((chunk: unknown, ...rest: unknown[]) => {
          if (!injectedFailure && typeof chunk === 'string' && chunk.includes('event: connected')) {
            injectedFailure = true
            raw.destroy(new Error('模拟首帧写入失败'))
            return false
          }
          return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
        }) as ServerResponse['write']
      },
      getSession: () =>
        Effect.succeed({
          sessionId: 'sess-first-frame-fail',
          userId: ADMIN_USER_ID,
          email: 'admin@verluma.dev',
          name: '系统超管',
          expiresAt: Temporal.Instant.fromEpochMilliseconds(BASE_NOW_MS + 60_000).toString(),
        }),
    })

    try {
      await fetch(`http://127.0.0.1:${server.port}/api/events/stream`, {
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=first-frame-fail',
        },
      }).catch((error: unknown) => {
        // 各平台可能先交付响应头，也可能直接报告 socket 断开。
        if (!injectedFailure || !(error instanceof TypeError)) {
          throw error
        }
      })

      expect(injectedFailure).toBe(true)
      await waitUntil(() => server.hub.getStats().totalConnections === 0)
      expect(server.hub.getStats().totalConnections).toBe(0)
    } finally {
      await server.close()
    }
  })
})
