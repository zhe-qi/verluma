import { Effect } from 'effect'
import Fastify from 'fastify'
import { expect, it } from 'vitest'

import { type WideEventPayload } from '@verluma/runtime'

import { createWideEventHooks, emitWideEventOnce } from './wide-event.ts'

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
  } finally {
    await app.close()
  }
})
