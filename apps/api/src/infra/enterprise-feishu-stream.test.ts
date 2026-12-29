import { getEventListeners } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'

import { Context, Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'

import { consumeFeishuEvents, runFeishuStream } from './enterprise-feishu-stream.ts'

const application = { platform: 'feishu', enterpriseId: 'tenant-1', appId: 'app-1' } as const
const credentials = { appSecret: 'fixture-secret', token: 'fixture-token' }
const endpoint = 'wss://msg-frontier.feishu.cn/ws/v2?device_id=1&service_id=9&ticket=fixture-ticket'
const handshake = (url: string) =>
  Response.json({ code: 0, data: { URL: url, ClientConfig: { PingInterval: 30 } } })
const envelope = (headers: Record<string, string> = {}) =>
  Buffer.from(
    JSON.stringify({
      schema: '2.0',
      header: {
        app_id: application.appId,
        tenant_key: application.enterpriseId,
        event_id: 'event-1',
        event_type: 'contact.department.updated_v3',
        token: credentials.token,
        ...headers,
      },
      event: { label: '测试分片' },
    }),
  )

// 独立合成 pbbp2.Frame，SeqID 为 2^53 + 1，确认包不能截断它。
function frame(payload: Buffer, seq = 0, sum = 1, service = 9) {
  const fields = [
    ['type', 'event'],
    ['message_id', 'message-1'],
    ['sum', String(sum)],
    ['seq', String(seq)],
  ] as const
  return Buffer.concat([
    Buffer.from([8, 129, 128, 128, 128, 128, 128, 128, 16, 16, 11, 24, service, 32, 1]),
    ...fields.map(([key, value]) =>
      Buffer.concat([
        Buffer.from([42, key.length + value.length + 4, 10, key.length]),
        Buffer.from(key),
        Buffer.from([18, value.length]),
        Buffer.from(value),
      ]),
    ),
    Buffer.from(
      payload.length < 128
        ? [66, payload.length]
        : [66, 128 + (payload.length % 128), Math.floor(payload.length / 128)],
    ),
    payload,
  ])
}

class Socket extends EventTarget {
  readonly send = vi.fn<(value: Buffer) => void>()
  readonly close = vi.fn<() => void>()
  push(bytes: Buffer) {
    this.dispatchEvent(new MessageEvent('message', { data: Uint8Array.from(bytes).buffer }))
  }
}

function setup() {
  const controller = new AbortController()
  const arrivals = [Promise.withResolvers<Socket>(), Promise.withResolvers<Socket>()]
  const fetch = vi.fn<typeof globalThis.fetch>(async () => handshake(endpoint))
  const connect = vi.fn<(url: string) => Socket>(() => {
    const next = arrivals.shift()
    const socket = new Socket()
    setImmediate(() => next?.resolve(socket))
    return socket
  })
  const options = { transport: { fetch, connect }, maxReconnects: 1, retryDelayMs: 1 }
  return {
    options,
    connect,
    controller,
    fetch,
    first: arrivals[0]!.promise,
    second: arrivals[1]!.promise,
    run: (handle: Parameters<typeof runFeishuStream>[3]) =>
      runFeishuStream(application, credentials, controller.signal, handle, options),
  }
}

describe('飞书长连接合成传输', () => {
  it('正常连接四次断开后仍能重新建立连接，取消租约只关闭当前连接', async () => {
    const f = setup()
    const sockets: Socket[] = []
    f.connect.mockImplementation(() => {
      const socket = new Socket()
      sockets.push(socket)
      setImmediate(() => {
        socket.dispatchEvent(new Event('open'))
        if (sockets.length === 5) {
          f.controller.abort()
        } else {
          socket.dispatchEvent(new Event('close'))
        }
      })
      return socket
    })
    await f.run(async () => true)
    expect(sockets).toHaveLength(5)
    for (const socket of sockets) {
      expect(socket.close).toHaveBeenCalledOnce()
      expect(getEventListeners(socket, 'message')).toHaveLength(0)
    }
  })

  it('固定握手、心跳和乱序分片，提交前不确认，重连后不重复核对', async () => {
    const f = setup()
    const pending = Promise.withResolvers<boolean>()
    const handle = vi.fn<Parameters<typeof runFeishuStream>[3]>(() => pending.promise)
    const done = f.run(handle)
    const socket = await f.first
    expect(f.fetch).toHaveBeenCalledWith(
      'https://open.feishu.cn/callback/ws/endpoint',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify({ AppID: application.appId, AppSecret: credentials.appSecret }),
      }),
    )
    expect(f.connect).toHaveBeenCalledWith(endpoint)
    socket.dispatchEvent(new Event('open'))
    expect(socket.send.mock.calls[0]![0].toString('hex')).toBe(
      '08001000180920002a0c0a0474797065120470696e67',
    )
    socket.send.mockClear()
    const event = envelope()
    const split = event.indexOf('测试') + 1
    socket.push(frame(event.subarray(split), 1, 2))
    socket.push(frame(event.subarray(split), 1, 2))
    expect(handle).not.toHaveBeenCalled()
    const last = frame(event.subarray(0, split), 0, 2)
    socket.push(last)
    socket.push(frame(event))
    expect(handle).toHaveBeenCalledExactlyOnceWith('event-1', expect.any(AbortSignal))
    expect(socket.send).not.toHaveBeenCalled()
    pending.resolve(true)
    await tick()
    const ack = socket.send.mock.calls[0]![0]
    expect(ack.subarray(0, 15)).toEqual(last.subarray(0, 15))
    expect(ack.toString()).toContain('biz_rt')
    expect(ack.toString().endsWith('{"code":200}')).toBe(true)
    expect(ack.toString()).not.toContain(credentials.token)
    socket.dispatchEvent(new Event('close'))
    const next = await f.second
    next.push(frame(event))
    expect(f.fetch).toHaveBeenCalledTimes(2)
    expect(handle).toHaveBeenCalledTimes(1)
    expect(next.send).toHaveBeenCalledOnce()
    f.controller.abort()
    await done
    expect(next.close).toHaveBeenCalledOnce()
    expect(getEventListeners(socket, 'message')).toHaveLength(0)
    expect(getEventListeners(f.controller.signal, 'abort')).toHaveLength(0)
  })
  it('拒绝截断帧、分片冲突、服务错配、租户错配和未订阅事件，异常或未提交时允许重投', async () => {
    const f = setup()
    const handle = vi
      .fn<Parameters<typeof runFeishuStream>[3]>(async () => true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('fixture-secret'))
    const done = f.run(handle)
    const socket = await f.first
    socket.push(Buffer.from([8, 128]))
    socket.push(frame(envelope(), 0, 0))
    socket.push(frame(envelope(), 1, 1))
    socket.push(frame(envelope(), 0, 1, 8))
    socket.push(frame(envelope(), 0, 2))
    socket.push(frame(envelope(), 1, 3))
    for (const key of ['app_id', 'tenant_key', 'token', 'event_type']) {
      socket.push(frame(envelope({ [key]: 'wrong' })))
    }
    await tick()
    expect(handle).not.toHaveBeenCalled()
    socket.push(frame(envelope()))
    await tick()
    socket.push(frame(envelope()))
    await tick()
    expect(socket.send).not.toHaveBeenCalled()
    socket.push(frame(envelope()))
    await tick()
    expect(socket.send).toHaveBeenCalledOnce()
    expect(handle).toHaveBeenCalledTimes(3)
    f.controller.abort()
    await done
  })
  it.each([
    'ws://msg-frontier.feishu.cn/ws/v2?service_id=9&device_id=1',
    'wss://other.example.com/ws/v2?service_id=9&device_id=1',
    endpoint + '&service_id=9',
  ])('拒绝异常网关，限制重试且错误中无连接票据 %s', async (url) => {
    const f = setup()
    f.fetch.mockImplementation(async () => handshake(url))
    await expect(f.run(async () => true)).rejects.toThrow(/^飞书长连接重连次数已达上限$/)
    expect(f.fetch).toHaveBeenCalledTimes(2)
    expect(f.connect).not.toHaveBeenCalled()
  })
  it('跨回调保留 Worker 上下文，取消后中断核对并释放连接', async () => {
    const f = setup()
    const tenant = Context.Service<string>('测试租户')
    const started = Promise.withResolvers<string>()
    const stopped = Promise.withResolvers<void>()
    const receive = consumeFeishuEvents(
      application,
      credentials,
      (id) =>
        Effect.gen(function* () {
          started.resolve((yield* tenant) + '/' + id)
          return yield* Effect.never.pipe(Effect.ensuring(Effect.sync(() => stopped.resolve())))
        }),
      f.options,
    )
    const done = Effect.runPromiseExit(receive.pipe(Effect.provideService(tenant, 'tenant-a')), {
      signal: f.controller.signal,
    })
    const socket = await f.first
    socket.push(frame(envelope()))
    expect(await started.promise).toBe('tenant-a/event-1')
    f.controller.abort()
    await done
    await stopped.promise
    expect(socket.send).not.toHaveBeenCalled()
    expect(socket.close).toHaveBeenCalledOnce()
  })
})
