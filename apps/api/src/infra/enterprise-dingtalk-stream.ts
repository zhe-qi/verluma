import { setTimeout as delay } from 'node:timers/promises'

import { type Context, Effect } from 'effect'
import { z } from 'zod'

import type { EnterpriseCredentials } from './enterprise-credentials.ts'
import type { DirectoryApplication } from './enterprise-directory.ts'
import { dingDirectoryEvents as directoryEvents } from './enterprise-events.ts'

// 协议与外联域名见 https://opensource.dingtalk.com/developerpedia/docs/learn/stream/protocol/
const gateway = 'https://api.dingtalk.com/v1.0/gateway/connections/open'
const handshake = z.object({
  endpoint: z.string().regex(/^wss:\/\/wss-open-connection\.dingtalk\.com(?::443)?\/connect$/),
  ticket: z.string().min(1).max(4096),
})
const identifier = z.string().min(1).max(256).regex(/^\S+$/)
const frame = z.object({
  specVersion: z.literal('1.0'),
  type: z.enum(['SYSTEM', 'EVENT']),
  headers: z.object({
    messageId: identifier,
    contentType: z.literal('application/json'),
    topic: identifier,
    eventCorpId: identifier.optional(),
    eventType: identifier.optional(),
    eventId: identifier.optional(),
  }),
  data: z.string(),
})
type StreamSocket = EventTarget & { send: (message: string) => void; close: () => void }
interface StreamOptions {
  /** 测试必须成对替换 HTTP 和长连接，避免仅替换握手时发起外联。 */
  readonly transport?: { fetch: typeof fetch; connect: (url: string) => StreamSocket }
  readonly retryDelayMs?: number
  readonly maxReconnects?: number
}

type Handler = (eventId: string, signal: AbortSignal) => Promise<boolean>

async function open(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  signal: AbortSignal,
  transport: NonNullable<StreamOptions['transport']>,
) {
  const response = await transport.fetch(gateway, {
    method: 'POST',
    redirect: 'error',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId: app.appId,
      clientSecret: credentials.appSecret,
      subscriptions: [{ type: 'EVENT', topic: '*' }],
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('钉钉连接凭证获取失败')
  }
  const { endpoint, ticket } = handshake.parse(await response.json())
  const url = new URL(endpoint)
  url.searchParams.set('ticket', ticket)
  signal.throwIfAborted()
  return transport.connect(url.href)
}

function parseFrame(event: Event) {
  if (
    !(event instanceof MessageEvent) ||
    typeof event.data !== 'string' ||
    event.data.length > 1024 * 1024
  ) {
    return null
  }
  try {
    const message = frame.parse(JSON.parse(event.data))
    if (message.type === 'EVENT') {
      // 只校验事件体格式，变更一律由业务层重新拉取。事件内容不入库、不写日志。
      const payload: unknown = JSON.parse(message.data)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return null
      }
    }
    return message
  } catch {
    return null
  }
}

interface Consumer {
  readonly handle: Handler
  readonly enterpriseId: string
  readonly completed: Map<string, number>
  busy: boolean
}

function consume(socket: StreamSocket, signal: AbortSignal, consumer: Consumer) {
  return new Promise<boolean>((resolve) => {
    let opened = false
    let healthy = false
    const lifetime = new AbortController()
    const listeners = { signal: lifetime.signal }
    let watchdog = setTimeout(stop, 10_000)
    function stop() {
      if (lifetime.signal.aborted) {
        return
      }
      clearTimeout(watchdog)
      lifetime.abort()
      socket.close()
      resolve(healthy)
    }
    function alive() {
      clearTimeout(watchdog)
      watchdog = setTimeout(stop, 120_000)
    }
    function reply(messageId: string, data: string) {
      if (lifetime.signal.aborted) {
        return
      }
      try {
        socket.send(
          JSON.stringify({
            code: 200,
            message: 'OK',
            headers: { messageId, contentType: 'application/json' },
            data,
          }),
        )
      } catch {
        stop()
      }
    }

    async function onMessage(event: Event) {
      const message = parseFrame(event)
      if (!message) {
        return
      }
      alive()
      healthy = opened
      const { type, headers, data } = message
      const { messageId, topic, eventCorpId, eventId, eventType } = headers
      if (type === 'SYSTEM') {
        if (topic === 'ping' || topic === 'disconnect') {
          reply(messageId, data)
        }
        if (topic === 'disconnect') {
          stop()
        }
        return
      }
      if (
        eventCorpId !== consumer.enterpriseId ||
        !eventId ||
        !eventType ||
        !directoryEvents.has(eventType) ||
        (topic !== '*' && topic !== 'dingTalk')
      ) {
        return
      }

      // 事件 ID 用于业务去重，消息 ID 只对应本次投递。失败、繁忙和被中断的请求由平台重投。
      const ack = JSON.stringify({ status: 'SUCCESS', message: 'success' })
      const now = performance.now()
      if ((consumer.completed.get(eventId) ?? 0) > now) {
        reply(messageId, ack)
        return
      }
      if (consumer.busy) {
        return
      }
      consumer.busy = true
      try {
        const success = await consumer.handle(eventId, lifetime.signal)
        if (success !== true || lifetime.signal.aborted) {
          return
        }
        consumer.completed.delete(eventId)
        if (consumer.completed.size >= 10_000) {
          const oldest = consumer.completed.keys().next().value
          if (oldest !== undefined) {
            consumer.completed.delete(oldest)
          }
        }
        consumer.completed.set(eventId, performance.now() + 300_000)
        reply(messageId, ack)
      } catch {
        // 业务失败不确认，清理旧的过期记录以允许重新投递。
        consumer.completed.delete(eventId)
      } finally {
        consumer.busy = false
      }
    }
    socket.addEventListener(
      'open',
      () => {
        opened = true
        alive()
      },
      listeners,
    )
    socket.addEventListener(
      'message',
      (event) => {
        void onMessage(event)
      },
      listeners,
    )
    socket.addEventListener('error', stop, listeners)
    socket.addEventListener(
      'close',
      (event) => {
        healthy ||= opened && (!('wasClean' in event) || event.wasClean === true)
        stop()
      },
      listeners,
    )
    signal.addEventListener('abort', stop, listeners)
    if (signal.aborted) {
      stop()
    }
  })
}

/** 一个调用对应一个已验明归属的企业内部应用。调用方负责多副本互斥和跨进程幂等。 */
export async function runDingTalkStream(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  signal: AbortSignal,
  handle: Handler,
  options: StreamOptions = {},
): Promise<void> {
  const limit = options.maxReconnects ?? 3
  const interval = options.retryDelayMs ?? 1000
  if (
    app.platform !== 'dingtalk' ||
    !app.enterpriseId.trim() ||
    !app.appId.trim() ||
    !credentials.appSecret.trim() ||
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 8 ||
    !Number.isFinite(interval) ||
    interval < 1
  ) {
    throw new Error('钉钉 Stream 配置无效')
  }
  const transport = options.transport ?? { fetch, connect: (url: string) => new WebSocket(url) }
  const consumer: Consumer = {
    handle,
    enterpriseId: app.enterpriseId,
    completed: new Map(),
    busy: false,
  }
  const cancelled = () => signal.aborted
  let attempt = 0
  while (attempt <= limit && !cancelled()) {
    let healthy = false
    try {
      if (attempt > 0) {
        // oxlint-disable-next-line no-await-in-loop -- 重连需要串行退避，每次重新换取一次性票据。
        await delay(Math.min(30_000, interval * 2 ** (attempt - 1)), undefined, { signal })
      }
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- 同一个企业应用同时仅保持一条连接。
      const socket = await open(app, credentials, signal, transport)
      // oxlint-disable-next-line no-await-in-loop -- 连接结束并释放监听器后才可开始下一次重连。
      healthy = await consume(socket, signal, consumer)
    } catch {
      // 丢弃可能包含票据或应用凭证的底层错误。
      if (cancelled()) {
        return
      }
    }
    // 经正常关闭或收到有效心跳后，重连仅占用一次基础退避，不累积过去的故障。
    attempt = healthy ? 1 : attempt + 1
  }
  if (!cancelled()) {
    throw new Error('钉钉 Stream 重连次数已达上限')
  }
}

// WebSocket 的消息由传输层发起，回调须继承 Worker 的租户、数据库等服务及本次连接的中断信号。
function streamHandler<R>(
  context: Context.Context<R>,
  handle: (id: string) => Effect.Effect<boolean, never, R>,
): Handler {
  const run = Effect.runPromiseWith(context)
  return (id, signal) => run(handle(id), { signal })
}
export function consumeDingTalkEvents<R>(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  handle: (id: string) => Effect.Effect<boolean, never, R>,
  options?: StreamOptions,
) {
  return Effect.gen(function* () {
    const onEvent = streamHandler(yield* Effect.context<R>(), handle)
    yield* Effect.tryPromise({
      try: (signal) => runDingTalkStream(app, credentials, signal, onEvent, options),
      catch: () => new Error('钉钉事件接收已中断'),
    })
  })
}
