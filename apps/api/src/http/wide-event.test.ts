import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import { SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { Effect, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'

import { type WideEventPayload } from '@verluma/runtime'

import {
  createWideEventHooks,
  deferWideEventOnDisconnect,
  emitWideEventOnce,
} from './wide-event.ts'

function inMemoryTracing() {
  const exporter = new InMemorySpanExporter()
  const runtime = ManagedRuntime.make(
    NodeSdk.layer(() => ({
      spanProcessor: new SimpleSpanProcessor({ exporter }),
    })),
  )
  return { exporter, runtime }
}

it.each(['同步', '异步'])('%s日志只刷出一次，onResponse 跳过提前刷出的请求', async (mode) => {
  const app = Fastify()
  const events: WideEventPayload[] = []
  const earlyResponse = Promise.withResolvers<void>()
  const normalResponse = Promise.withResolvers<void>()
  const record = (event: WideEventPayload) => {
    events.push(event)
  }
  const hooks = createWideEventHooks({
    emit: (event) => Effect.sync(() => record(event)),
    ...(mode === '同步' ? { emitSync: record } : {}),
  })
  app.addHook('onRequest', hooks.onRequest)
  app.addHook('onResponse', hooks.onResponse)
  app.addHook('onResponse', (request, _reply, done) => {
    const observed = request.url === '/early' ? earlyResponse : normalResponse
    observed.resolve()
    done()
  })
  app.get('/early', async (request, reply) => {
    hooks.get(request)?.addField('aiStop', { aborted: true })
    const pending = emitWideEventOnce(request, 202)
    expect(emitWideEventOnce(request, 503)).toBeUndefined()
    await pending
    expect(events).toHaveLength(1)
    return reply.code(204).send()
  })
  app.get('/normal', (_request, reply) => reply.code(201).send())

  try {
    const early = await app.inject('/early')
    expect(early.statusCode).toBe(204)
    await earlyResponse.promise
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      statusCode: 202,
      path: '/early',
      fields: { aiStop: { aborted: true } },
    })

    const normal = await app.inject('/normal')
    expect(normal.statusCode).toBe(201)
    await normalResponse.promise
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ statusCode: 201, path: '/normal' })
    expect(events[1]?.fields).not.toHaveProperty('clientAborted')
  } finally {
    await app.close()
  }
})

it.each(['客户端取消', '服务端连接超时', '流式收尾'])(
  '%s在响应头发送前只记录一次',
  async (cause) => {
    const timedOut = cause === '服务端连接超时'
    const app = Fastify({ connectionTimeout: timedOut ? 250 : 0 })
    const events: WideEventPayload[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const controller = new AbortController()
    const { exporter, runtime } = inMemoryTracing()
    const hooks = createWideEventHooks(
      {
        emit: (event) => Effect.sync(() => void events.push(event)),
      },
      runtime,
    )
    app.addHook('onRequest', hooks.onRequest)
    app.addHook('onResponse', hooks.onResponse)
    app.addHook('onTimeout', hooks.onTimeout)
    app.get('/pending', async (request, reply) => {
      if (cause === '流式收尾') {
        deferWideEventOnDisconnect(request)
        const closed = Promise.withResolvers<void>()
        reply.raw.once('close', () => closed.resolve())
        entered.resolve()
        await closed.promise
        hooks.get(request)?.addField('eventsBeforeCleanup', events.length)
        await emitWideEventOnce(request)
        return
      }
      entered.resolve()
      await release.promise
      return { ok: true }
    })

    try {
      const origin = await app.listen({ host: '127.0.0.1', port: 0 })
      const result = fetch(`${origin}/pending`, { signal: controller.signal }).catch(
        (error: unknown) => error,
      )
      await entered.promise
      if (!timedOut) {
        controller.abort()
      }
      expect(await result).toMatchObject({ name: timedOut ? 'TypeError' : 'AbortError' })
      await vi.waitFor(() => expect(events).toHaveLength(1))
      expect(events[0]).toMatchObject({
        path: '/pending',
        durationMs: expect.any(Number),
        fields: timedOut ? { connectionTimedOut: true } : { clientAborted: true },
      })
      expect(events[0]?.fields).not.toHaveProperty(
        timedOut ? 'clientAborted' : 'connectionTimedOut',
      )
      expect(Object.hasOwn(events[0]!.fields, 'eventsBeforeCleanup')).toBe(cause === '流式收尾')
      expect(events[0]?.fields.eventsBeforeCleanup).toBe(cause === '流式收尾' ? 0 : undefined)
      expect(events[0]).not.toHaveProperty('statusCode')
      expect(events[0]).not.toHaveProperty('errorTag')
    } finally {
      controller.abort()
      release.resolve()
      await app.close()
      const spans = exporter.getFinishedSpans()
      await runtime.dispose()
      expect(spans).toHaveLength(1)
      expect(spans[0]?.spanContext().spanId).toBe(events[0]?.otelSpanId)
      expect(spans[0]?.status.code).toBe(SpanStatusCode.ERROR)
    }
    expect(events).toHaveLength(1)
  },
)

it.each([
  [false, true],
  ['loopback', false],
  ['loopback', true],
] as const)(
  '仅显式受信代理可指定父节点和采样决策（代理 %s，开关 %s）',
  async (trustProxy, trustTraceparent) => {
    const { exporter, runtime } = inMemoryTracing()
    const events: WideEventPayload[] = []
    const upstream = '0123456789abcdef0123456789abcdef'
    const parent = '0123456789abcdef'
    const unsampled = `00-${upstream}-${parent}-00`
    const app = Fastify({ trustProxy })
    const hooks = createWideEventHooks(
      { emit: (event) => Effect.sync(() => void events.push(event)) },
      runtime,
      await runtime.context(),
      trustTraceparent,
    )
    app.addHook('onRequest', hooks.onRequest)
    app.addHook('onResponse', hooks.onResponse)
    app.get('/item/:id', async () => ({ ok: true }))
    try {
      const cases = [
        unsampled,
        unsampled.replace(parent + '-00', '0'.repeat(16) + '-00'),
        unsampled.replace(upstream, '0'.repeat(32)),
        unsampled.toUpperCase(),
        unsampled + '-extra',
      ]
      await Promise.all(
        cases.map((traceparent, index) =>
          app.inject({
            url: `/item/opaque-value-${index}?token=opaque-value`,
            headers: { traceparent, 'x-trace-id': upstream, 'x-forwarded-for': '192.0.2.1' },
          }),
        ),
      )
      await vi.waitFor(() => expect(events).toHaveLength(cases.length))
      const trusted = Boolean(trustProxy && trustTraceparent)
      for (const event of events) {
        const expectParent = trusted && event.path === '/item/opaque-value-0'
        expect(event.sampled).toBe(!expectParent)
        expect(event.otelTraceId === upstream).toBe(expectParent)
        expect(event.route).toBe('/item/:id')
      }
      const spans = exporter.getFinishedSpans()
      expect(spans).toHaveLength(cases.length - Number(trusted))
      expect(spans.every((span) => !span.parentSpanContext && span.name === 'GET /item/:id')).toBe(
        true,
      )
      expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain('opaque-value')
    } finally {
      await app.close()
      await runtime.dispose()
    }
  },
)
