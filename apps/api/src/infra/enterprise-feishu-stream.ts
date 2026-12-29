import { setTimeout as delay } from 'node:timers/promises'

import { type Context, Effect } from 'effect'
import { z } from 'zod'

import type { EnterpriseCredentials } from './enterprise-credentials.ts'
import type { DirectoryApplication } from './enterprise-directory.ts'
import { feishuEventId } from './enterprise-events.ts'
import { FeishuFrames, feishuPing } from './enterprise-feishu-frame.ts'

// https://github.com/larksuite/node-sdk/blob/210f32a5b245235074fca8b56f760349430808f5/ws-client/index.ts
const gateway = 'https://open.feishu.cn/callback/ws/endpoint'
const handshake = z.object({
  code: z.literal(0),
  data: z.object({
    URL: z
      .string()
      .max(8192)
      .regex(/^wss:\/\/msg-frontier\.feishu\.cn(?::443)?\/ws\/v2\?[^#\s]+$/),
    ClientConfig: z.object({ PingInterval: z.int().positive().max(600) }),
  }),
})

type StreamSocket = EventTarget & { send: (data: Buffer<ArrayBuffer>) => void; close: () => void }
interface StreamOptions {
  readonly transport?: { fetch: typeof fetch; connect: (url: string) => StreamSocket }
  readonly retryDelayMs?: number
  readonly maxReconnects?: number
}

type Handler = (id: string, signal: AbortSignal) => Promise<boolean>

async function open(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  signal: AbortSignal,
  transport: NonNullable<StreamOptions['transport']>,
) {
  const reply = await transport.fetch(gateway, {
    method: 'POST',
    redirect: 'error',
    headers: { locale: 'zh', 'Content-Type': 'application/json' },
    body: JSON.stringify({ AppID: app.appId, AppSecret: credentials.appSecret }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  })
  if (!reply.ok) {
    await reply.body?.cancel()
    throw new Error('飞书长连接凭证获取失败')
  }
  const { data } = handshake.parse(await reply.json())
  const params = new URL(data.URL).searchParams
  const service = params.get('service_id')
  if (
    !service ||
    !/^[1-9]\d{0,9}$/.test(service) ||
    Number(service) > 2147483647 ||
    params.getAll('service_id').length !== 1 ||
    !params.get('device_id')
  ) {
    throw new Error('飞书长连接参数无效')
  }
  signal.throwIfAborted()
  return {
    socket: transport.connect(data.URL),
    service: Number(service),
    interval: data.ClientConfig.PingInterval * 1000,
  }
}

interface Consumer {
  readonly app: DirectoryApplication
  readonly token?: string
  readonly handle: Handler
  readonly done: Set<string>
  busy: boolean
}

function consume(
  { socket, service, interval }: Awaited<ReturnType<typeof open>>,
  signal: AbortSignal,
  consumer: Consumer,
) {
  return new Promise<boolean>((resolve) => {
    let opened = false
    let healthy = false
    const frames = new FeishuFrames()
    const lifetime = new AbortController()
    const listeners = { signal: lifetime.signal }
    let watchdog = setTimeout(stop, 10_000)
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const sweep = setInterval(() => frames.expire(), 10_000)
    function stop() {
      if (lifetime.signal.aborted) {
        return
      }
      clearTimeout(watchdog)
      clearInterval(heartbeat)
      clearInterval(sweep)
      frames.clear()
      lifetime.abort()
      socket.close()
      resolve(healthy)
    }
    function alive() {
      clearTimeout(watchdog)
      watchdog = setTimeout(stop, interval * 2 + 5000)
    }
    function send(bytes: Buffer<ArrayBuffer>) {
      if (lifetime.signal.aborted) {
        return
      }
      try {
        socket.send(bytes)
      } catch {
        stop()
      }
    }
    async function receive(event: Event) {
      if (!(event instanceof MessageEvent) || !(event.data instanceof ArrayBuffer)) {
        return
      }
      const message = frames.push(event.data, service)
      if (!message) {
        return
      }
      healthy = opened
      if (message === 'pong') {
        alive()
        return
      }
      const id = feishuEventId(message.body, consumer.app, consumer.token)
      alive()
      if (consumer.done.has(id)) {
        send(message.ack())
        return
      }
      if (consumer.busy) {
        return
      }
      consumer.busy = true
      try {
        if ((await consumer.handle(id, lifetime.signal)) && !lifetime.signal.aborted) {
          const oldest = consumer.done.values().next().value
          if (consumer.done.size >= 1000 && oldest !== undefined) {
            consumer.done.delete(oldest)
          }
          consumer.done.add(id)
          send(message.ack())
        }
      } finally {
        consumer.busy = false
      }
    }
    socket.addEventListener(
      'open',
      () => {
        opened = true
        alive()
        const ping = feishuPing(service)
        send(ping)
        if (!lifetime.signal.aborted) {
          heartbeat = setInterval(() => send(ping), interval)
        }
      },
      { ...listeners, once: true },
    )
    socket.addEventListener(
      'message',
      (event) => {
        // 拒绝异常帧、未验证的来源及未提交的业务变更，不应答也不记录报文。
        void receive(event).catch(() => frames.clear())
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

export async function runFeishuStream(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  signal: AbortSignal,
  handle: Handler,
  options: StreamOptions = {},
) {
  const limit = options.maxReconnects ?? 3
  const interval = options.retryDelayMs ?? 1000
  if (
    app.platform !== 'feishu' ||
    !app.appId.trim() ||
    !app.enterpriseId.trim() ||
    !credentials.appSecret.trim() ||
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 8 ||
    !Number.isFinite(interval) ||
    interval < 1
  ) {
    throw new Error('飞书长连接配置无效')
  }
  const transport = options.transport ?? {
    fetch,
    connect(url: string) {
      const socket = new WebSocket(url)
      socket.binaryType = 'arraybuffer'
      return socket
    },
  }
  const consumer: Consumer = { app, token: credentials.token, handle, done: new Set(), busy: false }
  const cancelled = () => signal.aborted
  let attempt = 0
  while (attempt <= limit && !cancelled()) {
    let healthy = false
    try {
      if (attempt > 0) {
        // oxlint-disable-next-line no-await-in-loop -- 每次重连重新握手并串行退避。
        await delay(Math.min(30_000, interval * 2 ** (attempt - 1)), undefined, { signal })
      }
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- 连接释放后才能发起下一次握手。
      const current = await open(app, credentials, signal, transport)
      // oxlint-disable-next-line no-await-in-loop -- 每个应用只保持一个活动连接。
      healthy = await consume(current, signal, consumer)
    } catch {
      // 握手异常可能含临时凭证，重试时不透传异常详情。
      if (cancelled()) {
        return
      }
    }
    // 经正常关闭或收到有效心跳后，重连仅占用一次基础退避，不累积过去的故障。
    attempt = healthy ? 1 : attempt + 1
  }
  if (!cancelled()) {
    throw new Error('飞书长连接重连次数已达上限')
  }
}

function streamHandler<R>(
  context: Context.Context<R>,
  handle: (id: string) => Effect.Effect<boolean, never, R>,
): Handler {
  const run = Effect.runPromiseWith(context)
  return (id, signal) => run(handle(id), { signal })
}

export function consumeFeishuEvents<R>(
  app: DirectoryApplication,
  credentials: EnterpriseCredentials,
  handle: (id: string) => Effect.Effect<boolean, never, R>,
  options?: StreamOptions,
) {
  return Effect.gen(function* () {
    const onEvent = streamHandler(yield* Effect.context<R>(), handle)
    yield* Effect.tryPromise({
      try: (signal) => runFeishuStream(app, credentials, signal, onEvent, options),
      catch: () => new Error('飞书事件接收已中断'),
    })
  })
}
