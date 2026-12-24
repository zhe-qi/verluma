import { randomUUID } from 'node:crypto'

import fastifyRateLimit from '@fastify/rate-limit'
import { eq } from 'drizzle-orm'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify, { type LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthService, type AuthServiceShape } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService, type DbServiceShape } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { authLayerStub } from '#testing/stubs/index'
import { auditLogs, dictItems, dictTypes, roles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'
import { createWideEventCollector } from '@verluma/runtime'
import { createTypstCompiler, TypstError } from '@verluma/typst'

import { registerErrorHandlers } from '../errors.ts'
import { printingPlugin } from './printing.plugin.ts'

const { roleMember, userMember, dictUserStatus } = SEED_IDS
const origin = 'https://admin.example.test'
const headers = { origin, cookie: 'better-auth.session_token=printing-member' }
const url = '/api/admin/printing/dict-items/pdf'
const payload = { dictTypeId: dictUserStatus }
const session = {
  userId: userMember,
  sessionId: randomUUID(),
  name: '成员',
  email: null,
  expiresAt: '2099-01-01T00:00:00Z',
}
let harness: PgliteTestHarness
let db: DbServiceShape['adapterDb']
let runtime: ManagedRuntime.ManagedRuntime<
  DbService | AuditService | AuthService | AuthzService,
  unknown
>

beforeAll(async () => {
  harness = await createPgliteTestHarness()
  runtime = ManagedRuntime.make(
    Layer.mergeAll(
      harness.dbLayer,
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      AuthzService.layer,
      authLayerStub({
        sessionsByCookie: {
          'printing-member': session,
          expired: { ...session, expiresAt: '2000-01-01T00:00:00Z' },
        },
        sessionsByBearer: { admin: { ...session, userId: SEED_IDS.userSuperAdmin } },
      }),
    ),
  )
  db = (await runtime.runPromise(DbService)).adapterDb
  await seedDatabase(db)
})

afterAll(async () => {
  await runtime.dispose()
  await harness.close()
})

beforeEach(async () => {
  await db
    .update(users)
    .set({ mustChangePassword: false, status: 'active' })
    .where(eq(users.id, userMember))
  await db
    .update(roles)
    .set({ permissions: ['dict:read'] })
    .where(eq(roles.id, roleMember))
  await db.delete(auditLogs)
})

async function setup(forceEnrollment = false, auth?: AuthServiceShape) {
  const app = Fastify()
  const compiler = createTypstCompiler()
  const compile = vi.spyOn(compiler, 'compile')
  const close = vi.spyOn(compiler, 'close')
  const baseContext = await runtime.context()
  const wide = createWideEventCollector({ kind: 'http', traceId: 'pdf-test', startedAtMs: 0 })
  const shutdown = new AbortController()
  await app.register(fastifyRateLimit)
  app.addHook('onRequest', async (_, reply) => {
    reply.header('x-trace-id', 'pdf-test')
  })
  registerErrorHandlers(app)
  await app.register(printingPlugin, {
    compiler,
    env: {
      ADMIN_ORIGIN: origin,
      APP_PUBLIC_URL: 'https://api.example.test',
      AUTH_2FA_POLICY: forceEnrollment ? 'all' : 'optional',
      AUTH_2FA_ROLES: [],
    },
    auth: auth ?? Context.get(baseContext, AuthService),
    maxBodySize: 1024 * 1024,
    shutdownSignal: shutdown.signal,
    baseContext,
    getWideEvent: () => wide,
  })
  const post = (body: object = payload, requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: 'POST', url, headers: requestHeaders, payload: body })
  return { app, compile, close, post, wide, shutdown, [Symbol.asyncDispose]: () => app.close() }
}

function expectError(response: LightMyRequestResponse, status: number, code: string) {
  expect(response.statusCode).toBe(status)
  expect(response.json()).toMatchObject({ code, traceId: 'pdf-test' })
}

it('要求可信 Cookie、有效账号和实时字典权限，拒绝时不编译也不记成功审计', async () => {
  await using api = await setup()
  const { post, compile } = api
  expectError(await post(payload, { origin, authorization: 'Bearer admin' }), 401, 'UNAUTHORIZED')
  expectError(
    await post(payload, { origin, cookie: 'better-auth.session_token=expired' }),
    401,
    'UNAUTHORIZED',
  )
  expectError(await post(payload, { cookie: headers.cookie }), 403, 'FORBIDDEN')
  expectError(
    await post(payload, { ...headers, origin: 'https://other.example.test' }),
    403,
    'FORBIDDEN',
  )
  expectError(await post(payload, { ...headers, 'sec-fetch-site': 'cross-site' }), 403, 'FORBIDDEN')
  await db.update(users).set({ status: 'disabled' }).where(eq(users.id, userMember))
  expectError(await post(), 403, 'ACCOUNT_DISABLED')
  await db
    .update(users)
    .set({ status: 'active', mustChangePassword: true })
    .where(eq(users.id, userMember))
  expectError(await post(), 403, 'PASSWORD_CHANGE_REQUIRED')
  await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, userMember))
  await db.update(roles).set({ permissions: [] }).where(eq(roles.id, roleMember))
  expectError(await post(payload, { ...headers, authorization: 'Bearer admin' }), 403, 'FORBIDDEN')
  expect(compile).not.toHaveBeenCalled()
  expect(await db.select().from(auditLogs)).toEqual([])
})

it('强制两步验证时，未绑定的账号即使有读取权限也不能打印', async () => {
  await using api = await setup(true)
  expectError(await api.post(), 403, 'TWO_FACTOR_REQUIRED')
  expect(api.compile).not.toHaveBeenCalled()
})

it('真实 Cookie 在编译中被单端撤销，交付前和后续请求都拒绝且不记成功审计', async () => {
  const auth = await runtime.runPromise(
    AuthService.pipe(
      Effect.provide(
        AuthService.layerLive({
          NODE_ENV: 'test',
          APP_PUBLIC_URL: origin,
          ADMIN_ORIGIN: origin,
          BETTER_AUTH_URL: origin,
          BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
        }),
      ),
    ),
  )
  const login = await auth.handler(
    new Request(origin + '/api/auth/sign-in/username', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'member', password: 'VerlumaMember!2026' }),
    }),
  )
  expect(login.status).toBe(200)
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  const current = await runtime.runPromise(auth.getSession(new Headers({ cookie })))
  expect(current?.userId).toBe(userMember)
  const store = await runtime.runPromise(
    SessionStoreService.pipe(Effect.provide(SessionStoreService.layer)),
  )
  await using api = await setup(false, auth)
  api.compile.mockImplementationOnce(async () => {
    await runtime.runPromise(store.revokeSessionById(current!.sessionId, userMember))
    return Buffer.from('%PDF-')
  })
  expectError(await api.post(payload, { origin, cookie }), 401, 'UNAUTHORIZED')
  expectError(await api.post(payload, { origin, cookie }), 401, 'UNAUTHORIZED')
  expect(api.compile).toHaveBeenCalledTimes(1)
  expect(await db.select().from(auditLogs)).toHaveLength(0)
})

it('严格校验输入、过滤已删除字典，超过 500 项明确拒绝', async () => {
  await using api = await setup()
  const { post, compile } = api
  expectError(await post({ dictTypeId: 'invalid' }), 400, 'VALIDATION_ERROR')
  expectError(await post({ ...payload, template: 'injected' }), 400, 'VALIDATION_ERROR')
  expectError(await post({ ...payload, items: 'x'.repeat(1200) }), 413, 'BAD_REQUEST')
  const id = randomUUID()
  expectError(await post({ dictTypeId: id }), 404, 'NOT_FOUND')
  await db.insert(dictTypes).values({ id, code: 'large', name: '长清单' })
  await db.insert(dictItems).values(
    Array.from({ length: 501 }, (_, index) => ({
      dictTypeId: id,
      label: '第' + index + '项',
      value: 'key' + index,
    })),
  )
  const response = await post({ dictTypeId: id })
  expectError(response, 422, 'UNPROCESSABLE_ENTITY')
  expect(response.json().message).toContain('500')
  await db
    .update(dictTypes)
    .set({ deletedAt: Temporal.Instant.from('2026-01-01T00:00:00Z') })
    .where(eq(dictTypes.id, id))
  expectError(await post({ dictTypeId: id }), 404, 'NOT_FOUND')
  expect(compile).not.toHaveBeenCalled()
})

it('完整投影、稳定排序、停用项与中文生成真实 PDF，审计与日志不含正文', async () => {
  await using api = await setup()
  const id = randomUUID()
  const data = Array.from({ length: 500 }, (_, index) => ({
    id: randomUUID(),
    dictTypeId: id,
    label: '条目正文' + index,
    value: 'key' + index,
    sortOrder: index % 3,
    status: index % 2 ? ('active' as const) : ('disabled' as const),
    description: '内部备注',
    extra: { internal: '不应输出' },
  }))
  await db.insert(dictTypes).values({ id, code: 'printable', name: '字典示例', status: 'disabled' })
  await db.insert(dictItems).values([
    ...data,
    {
      dictTypeId: id,
      label: '已删',
      value: 'removed',
      deletedAt: Temporal.Instant.from('2026-01-01T00:00:00Z'),
    },
  ])
  const response = await api.post({ dictTypeId: id })
  expect(response.statusCode).toBe(200)
  expect(response.headers).toMatchObject({
    'cache-control': 'private, no-store',
    'content-disposition': 'inline; filename="dict-items.pdf"',
    'content-type': 'application/pdf',
    'x-content-type-options': 'nosniff',
  })
  expect(response.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
  expect(api.compile).toHaveBeenCalledTimes(1)
  expect(api.compile.mock.calls[0]![0].data).toEqual({
    name: '字典示例',
    code: 'printable',
    status: 'disabled',
    items: data
      .toSorted((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
      .map(({ label, value, status }) => ({ label, value, status })),
  })
  const events = await db.select().from(auditLogs)
  expect(events).toMatchObject([
    {
      actorId: userMember,
      action: 'printing:dict-items',
      resourceId: id,
      traceId: 'pdf-test',
      afterSnapshot: { template: 'dict-items', version: 1, bytes: response.rawPayload.length },
    },
  ])
  const wide = api.wide.finalize(1)
  expect(wide.dbQueries).toBe(4)
  expect(JSON.stringify([events, wide])).not.toMatch(/条目正文|内部备注|不应输出/)
})

it('空字典仍可打印，编译期间撤权则中止交付与审计', async () => {
  await using api = await setup()
  const id = randomUUID()
  await db.insert(dictTypes).values({ id, code: 'empty', name: '空字典' })
  expect((await api.post({ dictTypeId: id })).statusCode).toBe(200)
  expect(api.compile.mock.calls[0]![0].data).toMatchObject({ items: [] })
  api.compile.mockImplementationOnce(async () => {
    await db.update(roles).set({ permissions: [] }).where(eq(roles.id, roleMember))
    return Buffer.from('%PDF-')
  })
  expectError(await api.post(), 403, 'FORBIDDEN')
  expect(await db.select().from(auditLogs)).toHaveLength(1)
})

it('编译失败、资源缺失、超时、繁忙及超限都返回可追踪的脱敏错误', async () => {
  await using api = await setup()
  api.compile
    .mockRejectedValueOnce(new Error('原始内部错误'))
    .mockRejectedValueOnce(new TypstError('UNAVAILABLE'))
    .mockRejectedValueOnce(new TypstError('TIMEOUT'))
    .mockRejectedValueOnce(new TypstError('BUSY'))
    .mockRejectedValueOnce(new TypstError('LIMIT_EXCEEDED'))
  const failed = await api.post()
  expectError(failed, 503, 'SERVICE_UNAVAILABLE')
  expectError(await api.post(), 503, 'SERVICE_UNAVAILABLE')
  expectError(await api.post(), 504, 'GATEWAY_TIMEOUT')
  const busy = await api.post()
  expectError(busy, 503, 'SERVICE_UNAVAILABLE')
  expect(busy.json().message).toContain('队列')
  expectError(await api.post(), 422, 'UNPROCESSABLE_ENTITY')
  expect(JSON.stringify([failed.json(), api.wide.finalize(0)])).not.toContain('原始内部错误')
  expect(await db.select().from(auditLogs)).toHaveLength(0)
})

it('完整接收 POST 后浏览器断开和 API 停机都会中断编译', async () => {
  const { app, compile, close, shutdown, post } = await setup()
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  compile
    .mockImplementationOnce(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal!.addEventListener('abort', () => {
            cancelled.resolve()
            reject(new TypstError('ABORTED'))
          })
          started.resolve()
        }),
    )
    .mockImplementationOnce(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal!.addEventListener('abort', () => reject(new TypstError('ABORTED')))
          resumed.resolve()
        }),
    )
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 })
    const controller = new AbortController()
    const response = fetch(base + url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    await started.promise
    controller.abort()
    await expect(response).rejects.toMatchObject({ name: 'AbortError' })
    await cancelled.promise
    const interrupted = post().then((r) => r)
    await resumed.promise
    shutdown.abort()
    expectError(await interrupted, 503, 'SERVICE_UNAVAILABLE')
    expect(await db.select().from(auditLogs)).toHaveLength(0)
  } finally {
    await app.close()
  }
  expect(close).toHaveBeenCalledOnce()
})
