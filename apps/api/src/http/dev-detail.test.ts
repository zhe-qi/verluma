import { Readable } from 'node:stream'

import { implement } from '@orpc/server'
import { Context, Effect } from 'effect'
import Fastify from 'fastify'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { AuthService } from '#infra/auth.layer'
import { parseEnv } from '#infra/env'
import { authLayerStub } from '#testing/stubs/auth.stub'
import { contractRoute, publicProcedure } from '@verluma/contract'
import type { WideEventPayload } from '@verluma/runtime'

import { devDetails, sendDevEvent } from '../infra/dev-events.ts'
import { devInputInterceptors, registerDevDetail } from './dev-detail.ts'
import { openApiPlugin } from './plugins/openapi.plugin.ts'
import { rpcPlugin } from './plugins/rpc.plugin.ts'
import { createWideEventHooks } from './wide-event.ts'

vi.mock(import('../infra/dev-events.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  devDetails: vi.fn<typeof devDetails>(() => true),
  sendDevEvent: vi.fn<typeof sendDevEvent>(),
}))

const sentinel = 'DETAIL_NEVER_LEAVE_API_哨兵'
const events = vi.mocked(sendDevEvent)

afterEach(() => {
  vi.resetAllMocks()
})

function fixture() {
  const app = Fastify()
  const summaries: WideEventPayload[] = []
  const hooks = createWideEventHooks({
    emit: () => Effect.void,
    emitSync: (event) => {
      summaries.push(event)
    },
  })
  app.addHook('onRequest', hooks.onRequest)
  app.addHook('onResponse', hooks.onResponse)
  registerDevDetail(app, hooks.get)
  return { app, hooks, summaries }
}

async function buildApi() {
  const { app, hooks, summaries } = fixture()
  const params = implement(
    publicProcedure
      .meta(contractRoute({ method: 'GET', path: '/params' }))
      .input(z.object({ limit: z.int().min(1) })),
  )
  const dicts = implement(
    publicProcedure
      .meta(contractRoute({ method: 'GET', path: '/dicts/{code}' }))
      .input(z.object({ code: z.string() })),
  )
  const shared = {
    auth: await Effect.runPromise(Effect.provide(AuthService, authLayerStub())),
    effectRuntime: { context: async () => Context.empty() },
    env: parseEnv({
      NODE_ENV: 'development',
      APP_PUBLIC_URL: 'http://localhost:3000',
      ADMIN_ORIGIN: 'http://localhost:5173',
      DATABASE_URL: 'postgres://localhost/test',
      REDIS_URL: 'redis://localhost',
      BETTER_AUTH_URL: 'http://localhost:3000',
      BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
      S3_ENDPOINT: 'http://localhost:9000',
      S3_BUCKET: 'test',
      S3_ACCESS_KEY_ID: 'test',
      S3_SECRET_ACCESS_KEY: 'test',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    }),
    routers: {
      public: {
        params: {
          list: params.handler(({ input }) => ({
            items: Array.from({ length: input.limit }, () => ({
              key: 'sys.site_name',
              value: sentinel,
              valueType: 'string',
              extra: { token: sentinel },
            })),
            [sentinel]: { password: sentinel },
          })),
        },
        dicts: {
          getByCode: dicts.handler(({ input }) => ({
            code: input.code,
            name: sentinel,
            items: [{ value: 'active', sortOrder: 1, extra: { apiKey: sentinel } }],
          })),
        },
      },
      admin: {},
      client: {},
    },
    getWideEvent: hooks.get,
    maxBodySize: 1024 * 1024,
  }
  await app.register(rpcPlugin, shared)
  await app.register(openApiPlugin, shared)
  return { app, summaries }
}

it('并发同名业务 ID 的 RPC 正文和 OpenAPI 参数只关联各自的请求，宽事件不携带正文', async () => {
  const { app, summaries } = await buildApi()
  try {
    const headers = { 'x-trace-id': 'shared', authorization: encodeURIComponent(sentinel) }
    const [rpc, query, path] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/rpc/public/params/list',
        headers,
        payload: { json: { limit: 1, nested: { token: sentinel }, cursor: sentinel } },
      }),
      app.inject({
        method: 'GET',
        url: '/api/v1/public/params?limit=2&token=' + encodeURIComponent(sentinel),
        headers,
      }),
      app.inject({ method: 'GET', url: '/api/v1/public/dicts/record_status', headers }),
    ])
    expect([rpc.statusCode, query.statusCode, path.statusCode]).toEqual([200, 200, 200])
    expect(rpc.json().json.items[0].value).toBe(sentinel)
    expect(query.json().items).toHaveLength(2)
    expect(path.json().items[0].extra.apiKey).toBe(sentinel)
    const wire = JSON.stringify([summaries, events.mock.calls])
    expect(wire).not.toContain(sentinel)
    expect(wire).not.toContain(encodeURIComponent(sentinel))
    expect(new Set(summaries.map((row) => row.requestId)).size).toBe(3)
    function detail(url: string) {
      const summary = summaries.find((row) => row.path === url)!
      expect(summary.traceId).toBe('shared')
      return events.mock.calls.find(
        ([type, item]) => type === 'detail' && item.requestId === summary.requestId,
      )?.[1]
    }
    expect(detail('/api/rpc/public/params/list')).toMatchObject({
      request: { state: 'ok', data: { transport: 'oRPC', body: { limit: 1 } } },
      response: {
        state: 'ok',
        data: { json: { items: [{ valueType: 'string', value: '[已隐藏]' }] } },
      },
    })
    expect(detail('/api/v1/public/params')).toMatchObject({
      request: { state: 'ok', data: { transport: 'OpenAPI', query: { limit: 2 } } },
      response: {
        state: 'ok',
        data: { items: [{ key: 'sys.site_name' }, { key: 'sys.site_name' }] },
      },
    })
    expect(detail('/api/v1/public/dicts/record_status')).toMatchObject({
      request: { state: 'ok', data: { path: { code: 'record_status' } } },
      response: { state: 'ok', data: { items: [{ value: 'active', sortOrder: 1 }] } },
    })
  } finally {
    await app.close()
  }
})

it('错误响应只保留允许的错误码，两侧单独执行字节上限，原请求正常到达处理器', async () => {
  const { app } = await buildApi()
  try {
    const send = (limit: number) =>
      app.inject({
        method: 'POST',
        url: '/api/rpc/public/params/list',
        payload: { json: { limit, padding: sentinel.repeat(limit ? 1500 : 1) } },
      })
    expect((await send(0)).statusCode).toBe(400)
    expect(events).toHaveBeenLastCalledWith(
      'detail',
      expect.objectContaining({
        response: expect.objectContaining({
          state: 'ok',
          data: {
            json: { code: 'VALIDATION_ERROR' },
          },
        }),
      }),
    )
    const large = await send(1000)
    expect(large.statusCode).toBe(200)
    expect(large.json().json.items).toHaveLength(1000)
    expect(JSON.stringify(events.mock.calls)).not.toContain(sentinel)
    expect(events).toHaveBeenLastCalledWith(
      'detail',
      expect.objectContaining({
        request: expect.objectContaining({ state: 'truncated' }),
        response: expect.objectContaining({ state: 'truncated' }),
      }),
    )
  } finally {
    await app.close()
  }
})

it('敏感路由、未知类型和文件流只保留元数据，空正文与未采集区分，关闭采集立即生效', async () => {
  const { app } = fixture()
  app.post('/api/auth/login', (req, reply) => reply.send(req.body))
  app.get('/healthz', (_req, reply) => reply.type('application/json').send('{' + sentinel))
  app.get('/readyz', (_req, reply) => reply.code(503).send({ status: 'draining', token: sentinel }))
  app.get('/file', (_req, reply) =>
    reply.type('application/octet-stream').send(Readable.from([Buffer.from(sentinel)])),
  )
  app.get('/empty', (_req, reply) => reply.code(204).send())
  try {
    const auth = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: sentinel, nested: [{ secret: sentinel }] },
    })
    expect(auth.statusCode).toBe(200)
    expect(events.mock.calls.at(-1)?.[1]).toMatchObject({
      request: { state: 'skipped' },
      response: { state: 'skipped' },
    })
    expect((await app.inject('/healthz')).body).toBe('{' + sentinel)
    expect(events.mock.calls.at(-1)?.[1]).toMatchObject({ response: { state: 'skipped' } })
    await app.inject('/readyz')
    expect(events.mock.calls.at(-1)?.[1]).toMatchObject({
      response: { state: 'ok', data: { status: 'draining' } },
    })
    expect((await app.inject('/file')).body).toBe(sentinel)
    expect(events.mock.calls.at(-1)?.[1]).toMatchObject({
      response: { state: 'skipped', mediaType: 'application/octet-stream' },
    })
    await app.inject('/empty')
    expect(events.mock.calls.at(-1)?.[1]).toMatchObject({ response: { state: 'empty' } })
    await app.inject({ method: 'HEAD', url: '/readyz' })
    expect(events.mock.calls.at(-1)?.[1]).toMatchObject({ response: { state: 'empty' } })
    vi.mocked(devDetails).mockReturnValue(false)
    await app.inject('/readyz')
    expect(events).toHaveBeenCalledTimes(6)
    expect(JSON.stringify(events.mock.calls)).not.toContain(sentinel)
    expect(devInputInterceptors({ NODE_ENV: 'production' })).toEqual([])
  } finally {
    await app.close()
  }
})

it('真实 SSE 断连只发送一次元数据，后续请求正常；上传不记录文件名、边界和内容', async () => {
  const { app, summaries } = fixture()
  app.get('/stream', (_request, reply) => {
    reply.hijack()
    reply.raw.setHeader('content-type', 'text/event-stream')
    reply.raw.write('data: ' + sentinel + '\n\n')
  })
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_request, body, done) =>
    done(null, body),
  )
  app.post('/upload', (request, reply) =>
    reply.send({ uploaded: Buffer.isBuffer(request.body) && request.body.includes(sentinel) }),
  )
  const abort = new AbortController()
  try {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const response = await fetch(origin + '/stream', { signal: abort.signal })
    const first = await response.body!.getReader().read()
    expect(new TextDecoder().decode(first.value)).toContain(sentinel)
    abort.abort()
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(1))
    expect(events.mock.calls[0]?.[1]).toMatchObject({
      response: { state: 'skipped', mediaType: 'text/event-stream' },
    })
    expect(summaries[0]?.fields).toMatchObject({ clientAborted: true })
    const body = new FormData()
    body.set('file', new Blob([sentinel]), sentinel + '.txt')
    expect(await (await fetch(origin + '/upload', { method: 'POST', body })).json()).toEqual({
      uploaded: true,
    })
    expect(events).toHaveBeenCalledTimes(2)
    expect(events.mock.calls[1]?.[1]).toMatchObject({
      request: { state: 'skipped', mediaType: 'multipart/form-data' },
    })
    expect(JSON.stringify([summaries, events.mock.calls])).not.toContain(sentinel)
  } finally {
    abort.abort()
    await app.close()
  }
})
