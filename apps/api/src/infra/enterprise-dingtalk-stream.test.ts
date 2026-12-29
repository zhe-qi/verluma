import { getEventListeners } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'

import { Context, Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'

import { consumeDingTalkEvents, runDingTalkStream } from './enterprise-dingtalk-stream.ts'

type Handler = Parameters<typeof runDingTalkStream>[3]
const app = { platform: 'dingtalk', enterpriseId: 'corp-1', appId: 'app-1' } as const
const credentials = { appSecret: 'synthetic-secret' }
const endpoint = 'wss://wss-open-connection.dingtalk.com:443/connect'

class Socket extends EventTarget {
  readonly send = vi.fn<(body: string) => void>()
  readonly close = vi.fn<() => void>()
  push(headers: Record<string, string> = {}, type = 'EVENT', data = '{"userId":["employee-1"]}') {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          specVersion: '1.0',
          type,
          headers: {
            contentType: 'application/json',
            messageId: 'msg-1',
            topic: 'dingTalk',
            eventId: 'evt-1',
            eventType: 'label_user_change',
            eventCorpId: app.enterpriseId,
            ...headers,
          },
          data,
        }),
      }),
    )
  }
  replies() {
    return this.send.mock.calls.map(([value]) => JSON.parse(value))
  }
}

function fixture() {
  const controller = new AbortController()
  const arrivals = [Promise.withResolvers<Socket>(), Promise.withResolvers<Socket>()]
  let attempts = 0
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ endpoint, ticket: 'ticket+' + ++attempts }),
  )
  const connect = vi.fn<(url: string) => Socket>(() => {
    const socket = new Socket()
    setImmediate(() => arrivals[attempts - 1]?.resolve(socket))
    return socket
  })
  const run = (handle: Handler, maxReconnects = 1) =>
    runDingTalkStream(app, credentials, controller.signal, handle, {
      transport: { fetch, connect },
      retryDelayMs: 1,
      maxReconnects,
    })
  return {
    controller,
    fetch,
    connect,
    run,
    first: arrivals[0]!.promise,
    second: arrivals[1]!.promise,
  }
}

describe('钉钉 Stream 合成传输', () => {
  it('正常连接四次断开后仍能重新建立连接，取消租约只关闭当前连接', async () => {
    const f = fixture()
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

  it('固定握手，按企业和事件类型筛选，业务成功后仅回传对应消息 ID', async () => {
    const f = fixture()
    const pending = Promise.withResolvers<boolean>()
    const handle = vi.fn<Handler>(() => pending.promise)
    const done = f.run(handle)
    const socket = await f.first
    expect(f.fetch).toHaveBeenCalledTimes(1)
    const [url, init] = f.fetch.mock.calls[0]!
    expect(url).toBe('https://api.dingtalk.com/v1.0/gateway/connections/open')
    expect(init).toMatchObject({
      redirect: 'error',
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    })
    if (typeof init?.body !== 'string') {
      throw new Error('缺少钉钉连接请求体')
    }
    expect(JSON.parse(init.body)).toEqual({
      clientId: app.appId,
      clientSecret: credentials.appSecret,
      subscriptions: [{ type: 'EVENT', topic: '*' }],
    })
    expect(f.connect).toHaveBeenCalledWith(
      'wss://wss-open-connection.dingtalk.com/connect?ticket=ticket%2B1',
    )
    socket.push({ eventCorpId: 'other' })
    socket.push({ eventCorpId: '' })
    socket.push({ eventType: 'chat_add_member' })
    socket.push({}, 'CALLBACK')
    socket.push({}, 'EVENT', '{')
    expect(handle).not.toHaveBeenCalled()
    socket.push()
    socket.push({ messageId: 'msg-dup' })
    expect(handle).toHaveBeenCalledExactlyOnceWith('evt-1', expect.any(AbortSignal))
    expect(socket.send).not.toHaveBeenCalled()
    pending.resolve(true)
    await tick()
    expect(socket.replies()).toEqual([
      {
        code: 200,
        message: 'OK',
        headers: { messageId: 'msg-1', contentType: 'application/json' },
        data: JSON.stringify({ status: 'SUCCESS', message: 'success' }),
      },
    ])
    socket.push({ messageId: 'msg-2' })
    expect(handle).toHaveBeenCalledTimes(1)
    expect(socket.replies()[1].headers.messageId).toBe('msg-2')
    f.controller.abort()
    await done
    expect(socket.close).toHaveBeenCalledOnce()
    expect(getEventListeners(socket, 'message')).toHaveLength(0)
    expect(getEventListeners(f.controller.signal, 'abort')).toHaveLength(0)
  })

  it('业务拒绝或抛错均不确认，重投成功后才确认', async () => {
    const f = fixture()
    const handle = vi
      .fn<Handler>(async () => true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('synthetic-secret'))
    const done = f.run(handle)
    const socket = await f.first
    socket.push()
    await tick()
    socket.push()
    await tick()
    expect(socket.send).not.toHaveBeenCalled()
    socket.push()
    await tick()
    expect(handle).toHaveBeenCalledTimes(3)
    expect(socket.send).toHaveBeenCalledOnce()
    f.controller.abort()
    await done
  })

  it('断线后换新票据，跨连接重放不重复执行业务，达到重连上限退出', async () => {
    const f = fixture()
    const handle = vi.fn<Handler>(async () => true)
    const done = f.run(handle)
    const first = await f.first
    first.push({ eventType: 'emp_label_scope_change' })
    await tick()
    first.push({ topic: 'ping' }, 'SYSTEM', '{"heartbeat":1}')
    first.push({ topic: 'disconnect' }, 'SYSTEM', '{}')
    expect(
      first
        .replies()
        .map((r) => r.data)
        .slice(1),
    ).toEqual(['{"heartbeat":1}', '{}'])
    const second = await f.second
    expect(f.connect.mock.calls[1]?.[0]).toContain('ticket=ticket%2B2')
    second.push({ messageId: 'new-id', eventType: 'emp_label_scope_change' })
    expect(second.replies()[0].headers.messageId).toBe('new-id')
    expect(handle).toHaveBeenCalledOnce()
    second.dispatchEvent(new Event('error'))
    await expect(done).rejects.toThrow(/^钉钉 Stream 重连次数已达上限$/)
    expect(f.fetch).toHaveBeenCalledTimes(2)
    expect(second.close).toHaveBeenCalledOnce()
  })

  it('握手连续失败时不泄露凭证，次数有界', async () => {
    const f = fixture()
    f.fetch.mockRejectedValue(new Error('synthetic-secret'))
    await expect(f.run(async () => true, 2)).rejects.toThrow(/^钉钉 Stream 重连次数已达上限$/)
    expect(f.fetch).toHaveBeenCalledTimes(3)
    expect(f.connect).not.toHaveBeenCalled()
  })

  it.each([
    'ws://wss-open-connection.dingtalk.com/connect',
    'wss://other.invalid/connect',
    endpoint + '?ticket=bad',
    endpoint.replace('443', '445'),
  ])('拒绝未验证的连接地址 %s', async (value) => {
    const f = fixture()
    f.fetch.mockResolvedValue(Response.json({ endpoint: value, ticket: 'ticket' }))
    await expect(f.run(async () => true, 0)).rejects.toThrow(/^钉钉 Stream 重连次数已达上限$/)
    expect(f.connect).not.toHaveBeenCalled()
  })

  it('取消握手时中断 HTTP 请求，并且不再建立长连接', async () => {
    const f = fixture()
    const started = Promise.withResolvers<AbortSignal>()
    f.fetch.mockImplementation(async (_url, init) => {
      if (!init?.signal) {
        throw new Error('握手请求缺少取消信号')
      }
      started.resolve(init.signal)
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener('abort', () => reject(new Error('模拟握手取消')), {
          once: true,
        }),
      )
    })
    const done = f.run(async () => true)
    const signal = await started.promise
    f.controller.abort()
    await done
    expect(signal.aborted).toBe(true)
    expect(f.fetch).toHaveBeenCalledOnce()
    expect(f.connect).not.toHaveBeenCalled()
  })

  it('取消连接会中断正在处理的事件，旧调用返回时不会发确认', async () => {
    const f = fixture()
    const pending = Promise.withResolvers<boolean>()
    const active: AbortSignal[] = []
    const done = f.run((_eventId, signal) => {
      active.push(signal)
      return pending.promise
    })
    const socket = await f.first
    socket.push({ eventType: 'user_leave_org' })
    f.controller.abort()
    await done
    pending.resolve(true)
    await tick()
    expect(active[0]?.aborted).toBe(true)
    expect(socket.send).not.toHaveBeenCalled()
    expect(f.fetch).toHaveBeenCalledOnce()
  })
})

it('接收回调继承服务上下文，停机中断在途核对且不确认', async () => {
  const f = fixture()
  const tenant = Context.Service<string>('测试租户')
  const started = Promise.withResolvers<string>()
  const stopped = Promise.withResolvers<void>()
  const receive = consumeDingTalkEvents(
    app,
    credentials,
    (eventId) =>
      Effect.gen(function* () {
        const id = yield* tenant
        started.resolve(id + '/' + eventId)
        return yield* Effect.never.pipe(Effect.ensuring(Effect.sync(() => stopped.resolve())))
      }),
    { transport: { fetch: f.fetch, connect: f.connect } },
  )
  const done = Effect.runPromiseExit(receive.pipe(Effect.provideService(tenant, 'tenant-a')), {
    signal: f.controller.signal,
  })
  const socket = await f.first
  socket.push()
  expect(await started.promise).toBe('tenant-a/evt-1')
  f.controller.abort()
  await done
  await stopped.promise
  expect(socket.send).not.toHaveBeenCalled()
  expect(socket.close).toHaveBeenCalledOnce()
})
