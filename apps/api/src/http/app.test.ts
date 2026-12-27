import * as NodeSdk from '@effect/opentelemetry/NodeSdk'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { createORPCClient, ORPCError } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import { call, implement, type RouterClient } from '@orpc/server'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Context, Effect, Layer, ManagedRuntime } from 'effect'
import { Redis } from 'ioredis'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  A2A_EXPORT_FILE_TASK,
  A2A_EXPORT_FILE_TASK_DESC,
  executeExportJob,
} from '#features/exports/service'
import { createTasks as createExportHatchetTasks } from '#features/exports/tasks'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { CsvService } from '#infra/csv'
import { DbService } from '#infra/db.layer'
import { projectDevSpan } from '#infra/dev-spans'
import { parseEnv, type AppEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { SessionStoreService } from '#infra/session-store'
import { createAppRouters } from '#router'
import { createOrpcEffectContextFromBase, handlerGen } from '#shared/orpc'
import { type AppRouterContext } from '#shared/router-context'
import { SseHubService } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  auditLayerStub,
  authLayerStub,
  createHatchetStub,
  storageLayerStub,
} from '#testing/stubs/index'
import {
  ALL_PERMISSIONS,
  OPENAPI_CONTRACT_SCOPES,
  adminContract,
  collectAuditedRoutes,
  contractRoute,
  createOffsetQuerySchema,
  publicProcedure,
} from '@verluma/contract'
import { users } from '@verluma/db/schema'
import { seedDatabase, SEED_IDS } from '@verluma/db/seed'
import { HealthRegistry, WideEventSink, type WideEventPayload } from '@verluma/runtime'

import { createHttpApp } from './app.ts'

const postgresUrl = process.env['VERLUMA_TEST_POSTGRES_URL'] ?? ''

/**
 * 官方 MCP transport 对 Streamable HTTP 请求以 SSE 帧响应，
 * 这里取最后一个可解析的 `data:` 帧作为 JSON-RPC 结果。
 */
function parseMcpJsonRpc(body: string): Record<string, unknown> {
  const frames = body.split('\n\n').filter((frame) => frame.trim().length > 0)
  for (const frame of frames.toReversed()) {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .join('')
    if (data.length === 0) {
      continue
    }
    try {
      return JSON.parse(data) as Record<string, unknown>
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error
      }
    }
  }
  throw new Error(`未找到可解析的 MCP 响应帧：${body.slice(0, 200)}`)
}

/**
 * 递归读取 SSE 响应流，直到累计文本满足断言条件（命中即返回累计缓冲区）。
 * 用递归而非循环，天然规避 `no-await-in-loop` 并保留已读前缀。
 */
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

describe('Fastify 5 插件化 HTTP 壳、oRPC/OpenAPI/Scalar/MCP 与安全边界（fastify.inject）', () => {
  let harness: PgliteTestHarness
  const emittedEvents: WideEventPayload[] = []

  const env = parseEnv({
    NODE_ENV: 'development',
    APP_ROLE: 'all',
    APP_PORT: '3000',
    APP_HOST: '127.0.0.1',
    APP_TRUST_PROXY: 'loopback',
    APP_PUBLIC_URL: 'http://localhost:3000',
    ADMIN_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://verluma_app:dev@localhost:5432/verluma',
    DATABASE_MIGRATE_URL: 'postgres://postgres:dev@localhost:5432/verluma',
    REDIS_URL: 'redis://localhost:6379/0',
    BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3000',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'verluma-private',
    S3_ACCESS_KEY_ID: 'minioadmin',
    S3_SECRET_ACCESS_KEY: 'minioadmin',
    S3_FORCE_PATH_STYLE: 'true',
    CAPTCHA_PROVIDER: 'stub',
    HATCHET_PROVIDER: 'stub',
    HATCHET_CLIENT_TOKEN: '',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    OTEL_SERVICE_NAME: 'verluma-api',
    LOG_LEVEL: 'info',
  })

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  async function buildTestApp(options?: {
    readonly maxBodySize?: number
    readonly rateLimitRedis?: Parameters<typeof createHttpApp>[0]['rateLimitRedis']
    readonly webhookCalls?: Array<{ provider: string; rawText: string }>
    readonly extraPublicRouter?: Record<string, unknown>
    readonly includeAuthz?: boolean
    readonly includeA2aExport?: boolean
    readonly liveAuth?: boolean
    readonly clock?: Clock.Clock
    readonly spans?: InMemorySpanExporter
    /** 覆盖模组级共享 env（仅用于验证启动期配置边界） */
    readonly env?: AppEnv
  }) {
    const sessionStore = options?.liveAuth
      ? await Effect.runPromise(
          Effect.provide(
            SessionStoreService,
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        )
      : undefined
    const baseRuntimeLayer = Layer.mergeAll(
      harness.dbLayer,
      ...(options?.spans
        ? [
            NodeSdk.layer(() => ({
              spanProcessor: new SimpleSpanProcessor({ exporter: options.spans! }),
            })),
          ]
        : []),
      SseHubService.layer({ subscribeBroadcast: false }),
      ...(sessionStore ? [Layer.succeed(SessionStoreService, sessionStore)] : []),
    )
    const runtimeLayer = options?.includeAuthz
      ? Layer.merge(baseRuntimeLayer, AuthzService.layer)
      : baseRuntimeLayer
    const stubHatchet = createHatchetStub()
    const a2aRuntime = options?.includeA2aExport
      ? ManagedRuntime.make(
          Layer.mergeAll(
            baseRuntimeLayer,
            AuthzService.layer,
            auditLayerStub(),
            stubHatchet.layer,
            storageLayerStub(),
            CsvService.layer,
            IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
          ),
        )
      : undefined
    const dbRuntime = ManagedRuntime.make(
      options?.clock
        ? Layer.merge(runtimeLayer, Layer.succeed(Clock.Clock, options.clock))
        : runtimeLayer,
    )
    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const auth = await Effect.runPromise(
      Effect.provide(
        AuthService,
        options?.liveAuth
          ? AuthService.layerLive(env).pipe(Layer.provide(baseRuntimeLayer))
          : authLayerStub({
              sessionsByCookie: {
                'session-cookie-ok': {
                  sessionId: 'sess-cookie-1',
                  userId: '0195b4e2-0000-7000-8000-000000000201',
                  email: 'admin@verluma.dev',
                  name: '系统超管',
                  expiresAt: '2099-12-31T23:59:59Z',
                },
              },
              sessionsByBearer: {
                'bearer-admin-ok': {
                  sessionId: 'sess-bearer-admin',
                  userId: '0195b4e2-0000-7000-8000-000000000201',
                  email: 'admin@verluma.dev',
                  name: '系统超管',
                  expiresAt: '2099-12-31T23:59:59Z',
                },
                'bearer-token-ok': {
                  sessionId: 'sess-bearer-1',
                  userId: '0195b4e2-0000-7000-8000-000000000202',
                  email: 'member@verluma.dev',
                  name: '研发成员',
                  expiresAt: '2099-12-31T23:59:59Z',
                },
              },
            }),
      ),
    )

    const wideEventSink = WideEventSink.of({
      emit: (event) =>
        Effect.sync(() => {
          emittedEvents.push(event)
        }),
    })

    const baseRouters = createAppRouters()
    const routers = options?.extraPublicRouter
      ? {
          ...baseRouters,
          public: {
            ...baseRouters.public,
            ...options.extraPublicRouter,
          },
        }
      : baseRouters

    const app = await createHttpApp({
      env: options?.env ?? env,
      health,
      wideEventSink,
      auth,
      effectRuntime: dbRuntime,
      ...(a2aRuntime !== undefined ? { effectRuntime: a2aRuntime } : {}),
      routers,
      rateLimitRedis: options?.rateLimitRedis,
      maxBodySize: options?.maxBodySize,
      onWebhook: async ({ provider, rawBody }) => {
        options?.webhookCalls?.push({ provider, rawText: rawBody.toString('utf8') })
        return { status: 200, contentType: 'text/plain', body: 'success' }
      },
    })

    return {
      app,
      health,
      runtime: dbRuntime,
      a2aRuntime,
      sessionStore,
      stubHatchet,
      wideEventSink,
      close: async () => {
        await app.close()
        await a2aRuntime?.dispose()
        await dbRuntime.dispose()
      },
    }
  }

  it('相同业务编号和上游追踪的并发真实请求，服务端 Span、异步子树和 SQL 按请求独立关联', async () => {
    const exporter = new InMemorySpanExporter()
    const query = publicProcedure
      .meta(contractRoute({ method: 'GET', path: '/probe/{result}', summary: '请求关联探针' }))
      .input(z.object({ result: z.string() }))
      .output(z.number())
    const probe = implement(query)
      .$context<AppRouterContext>()
      .handler(
        handlerGen(function* ({ input }) {
          const db = yield* DbService
          yield* Effect.all(
            ['first', 'second'].map((branch) =>
              Effect.sleep('1 millis').pipe(Effect.withSpan(`probe.${input.result}.${branch}`)),
            ),
            { concurrency: 2 },
          )
          const rows = yield* db.withTransaction(
            db.executeRows<{ value: number }>(
              input.result === 'ok' ? sql`SELECT 1 AS value` : sql`SELECT 1/0 AS value`,
            ),
          )
          return rows[0]!.value
        }),
      )
    const { app, close } = await buildTestApp({
      spans: exporter,
      env: { ...env, APP_TRUST_TRACEPARENT: true },
      extraPublicRouter: { probe },
    })
    const traceId = 'same-business-id'
    const upstream = 'bcdef123456789abcdef123456789abc'
    const parent = '123456789abcdef0'
    const headers = {
      'x-trace-id': traceId,
      'x-forwarded-for': '192.0.2.1',
      traceparent: `00-${upstream}-${parent}-01`,
    }
    try {
      const origin = await app.listen({ host: '127.0.0.1', port: 0 })
      const responses = await Promise.all(
        ['ok', 'fail'].map((result) =>
          fetch(`${origin}/api/v1/public/probe/${result}`, { headers }),
        ),
      )
      expect(responses.map((res) => res.status)).toEqual([200, 500])
      expect(responses.map((res) => res.headers.get('x-trace-id'))).toEqual([traceId, traceId])
      await Promise.all(responses.map((res) => res.text()))
      const events = emittedEvents.filter((event) => event.traceId === traceId)
      expect(events).toHaveLength(2)
      expect(new Set(events.map((event) => event.requestId)).size).toBe(2)
      const spans = exporter.getFinishedSpans()
      expect(spans.filter((span) => span.kind === SpanKind.SERVER)).toHaveLength(2)
      for (const event of events) {
        const result = event.statusCode === 200 ? 'ok' : 'fail'
        expect(event).toMatchObject({
          requestId: expect.any(String),
          sampled: true,
          otelTraceId: upstream,
          route: '/api/v1/public/probe/{result}',
          dbQueries: 1,
        })
        const children = (id: string | undefined) =>
          spans.filter(
            (span) =>
              span.parentSpanContext?.spanId === id && span.spanContext().traceId === upstream,
          )
        const root = children(parent).find((span) => span.spanContext().spanId === event.otelSpanId)
        expect(root?.name).toBe('GET /api/v1/public/probe/{result}')
        expect(root?.attributes['verluma.request_id']).toBe(event.requestId)
        expect(root?.attributes['http.response.status_code']).toBe(event.statusCode)
        expect(root?.status.code).toBe(
          result === 'ok' ? SpanStatusCode.UNSET : SpanStatusCode.ERROR,
        )
        const handler = children(event.otelSpanId).find((span) => span.name === 'rpc.handler')
        expect(handler).toBeDefined()
        const nested = children(handler!.spanContext().spanId)
        expect(nested.map((span) => span.name).sort()).toEqual([
          `probe.${result}.first`,
          `probe.${result}.second`,
          'sql.transaction',
        ])
        const tx = nested.find((span) => span.name === 'sql.transaction')!
        const statements = children(tx.spanContext().spanId)
        const safe = statements.map(projectDevSpan)
        expect(safe.map((span) => span.name)).toEqual([
          'SQL BEGIN',
          'SQL SET', // PGlite 测试夹具按事务切换至非特权角色。
          'SQL SELECT',
          result === 'ok' ? 'SQL COMMIT' : 'SQL ROLLBACK',
        ])
        expect(safe[2]?.status.code).toBe(
          result === 'ok' ? SpanStatusCode.UNSET : SpanStatusCode.ERROR,
        )
        expect(JSON.stringify(safe)).not.toContain('SELECT 1')
        const nanos = ([seconds, fraction]: [number, number]) =>
          BigInt(seconds) * 1_000_000_000n + BigInt(fraction)
        expect(nanos(root!.startTime)).toBeLessThanOrEqual(nanos(handler!.startTime))
        expect(nanos(root!.endTime)).toBeGreaterThanOrEqual(nanos(handler!.endTime))
      }
    } finally {
      await close()
    }
  })

  it('普通客户端并发复用业务编号时分别创建根追踪，关联真实权限检查、服务和 SQL', async () => {
    const spans = new InMemorySpanExporter()
    const { app, close } = await buildTestApp({ spans, includeAuthz: true })
    const traceId = 'duplicate-client-log-id'
    try {
      const responses = await Promise.all(
        [1, 2].map((page) =>
          app.inject({
            method: 'POST',
            url: '/api/rpc/admin/params/list',
            headers: {
              origin: 'http://localhost:5173',
              cookie: 'better-auth.session_token=session-cookie-ok',
              'x-trace-id': traceId,
            },
            payload: { json: { page, pageSize: 1 } },
          }),
        ),
      )
      expect(responses.map((res) => res.statusCode)).toEqual([200, 200])
      const events = emittedEvents.filter((event) => event.traceId === traceId)
      expect(events).toHaveLength(2)
      expect(new Set(events.map((event) => event.otelTraceId)).size).toBe(2)
      for (const event of events) {
        expect(event.route).toBe('/api/rpc/admin/params/list')
        const trace = spans
          .getFinishedSpans()
          .filter((span) => span.spanContext().traceId === event.otelTraceId)
          .map(projectDevSpan)
        const span = (name: string) => trace.find((item) => item.name === name)!
        expect(span('POST /api/rpc/admin/params/list').spanContext().spanId).toBe(event.otelSpanId)
        expect(span('access.guard').parentSpanContext?.spanId).toBe(event.otelSpanId)
        expect(span('authz.authorize').parentSpanContext?.spanId).toBe(
          span('access.guard').spanContext().spanId,
        )
        expect(span('params.list').parentSpanContext?.spanId).toBe(
          span('rpc.handler').spanContext().spanId,
        )
        expect(trace.some((item) => item.name === 'SQL SELECT params')).toBe(true)
      }
    } finally {
      await close()
    }
  })

  it('插件 health：/healthz 返回 200 且含 X-Trace-Id，markDraining 后 /readyz 立即返回 503', async () => {
    const { app, health, close } = await buildTestApp()
    try {
      const liveRes = await app.inject({ method: 'GET', url: '/healthz' })
      expect(liveRes.statusCode).toBe(200)
      expect(liveRes.headers['x-trace-id']).toBeTruthy()
      expect(liveRes.json()).toMatchObject({ status: 'ok' })

      const readyBefore = await app.inject({ method: 'GET', url: '/readyz' })
      expect(readyBefore.statusCode).toBe(200)
      expect(liveRes.headers['x-ratelimit-limit']).toBeUndefined()
      expect(readyBefore.headers['x-ratelimit-limit']).toBeUndefined()

      await Effect.runPromise(health.markDraining)
      const readyDraining = await app.inject({ method: 'GET', url: '/readyz' })
      expect(readyDraining.statusCode).toBe(503)
      expect(readyDraining.json()).toMatchObject({ status: 'draining' })
    } finally {
      await close()
    }
  })

  it('就绪探针合并并发请求、缓存汇总，排空时绕过缓存与正在运行的探针', async () => {
    const clock = Context.get(Context.empty(), Clock.Clock)
    const now = vi.spyOn(clock, 'monotonicTimeNanosUnsafe').mockReturnValue(100_000_000n)
    const { app, health, close } = await buildTestApp({ clock })
    let checks = 0
    let gate = Promise.withResolvers<void>()
    const unregister = await Effect.runPromise(
      health.register({
        name: 'private-dependency-name',
        check: Effect.promise(() => {
          checks += 1
          return gate.promise
        }),
      }),
    )
    const ready = () => app.inject({ method: 'GET', url: '/readyz' }).then((response) => response)
    try {
      expect(app.server.requestTimeout).toBe(30_000)
      expect(app.server.timeout).toBeGreaterThan(15_000)
      const concurrent = Promise.all([ready(), ready(), ready()])
      await vi.waitFor(() => expect(checks).toBe(1))
      gate.resolve()
      for (const response of await concurrent) {
        expect(response.statusCode).toBe(200)
        expect(response.json()).toEqual({ status: 'ok' })
      }
      now.mockReturnValue(2_099_000_000n)
      expect((await ready()).json()).toEqual({ status: 'ok' })
      expect(checks).toBe(1)

      now.mockReturnValue(2_101_000_000n)
      gate = Promise.withResolvers<void>()
      const pending = ready()
      await vi.waitFor(() => expect(checks).toBe(2))
      await Effect.runPromise(health.markDraining)
      const draining = await ready()
      expect(draining.statusCode).toBe(503)
      expect(draining.json()).toEqual({ status: 'draining' })
      gate.resolve()
      expect((await pending).statusCode).toBe(503)
    } finally {
      gate.resolve()
      now.mockRestore()
      await Effect.runPromise(unregister)
      await close()
    }
  })

  it('限流弹性：/healthz & /readyz 绝不触碰 Redis，且 Redis 故障时业务路由 fail-open（skipOnError）', async () => {
    let redisCommandCalls = 0
    const brokenRedis = new Redis({ lazyConnect: true, maxRetriesPerRequest: 0 })
    brokenRedis.on('error', () => {})
    brokenRedis.defineCommand = (name: string) => {
      Object.defineProperty(brokenRedis, name, {
        configurable: true,
        value: (...args: readonly unknown[]) => {
          redisCommandCalls += 1
          const cb = args[args.length - 1]
          if (typeof cb === 'function') {
            cb(new Error('Redis connection lost'))
          }
        },
      })
    }

    const { app, close } = await buildTestApp({ rateLimitRedis: brokenRedis })
    try {
      const liveRes = await app.inject({ method: 'GET', url: '/healthz' })
      const readyRes = await app.inject({ method: 'GET', url: '/readyz' })
      expect(liveRes.statusCode).toBe(200)
      expect(readyRes.statusCode).toBe(200)
      expect(redisCommandCalls).toBe(0)

      // 业务路由在 Redis 限流存储异常时应 fail-open 放行，不得返回 500
      const publicRes = await app.inject({ method: 'GET', url: '/api/v1/public/params' })
      expect(publicRes.statusCode).toBe(200)
      expect(redisCommandCalls).toBeGreaterThan(0)
    } finally {
      brokenRedis.disconnect()
      await close()
    }
  })

  it('插件 auth：透传 Better Auth 路由并通过 getSetCookie() 完整保留多条 Set-Cookie', async () => {
    const { app, close } = await buildTestApp()
    try {
      const okRes = await app.inject({ method: 'GET', url: '/api/auth/ok' })
      expect(okRes.statusCode).toBe(200)
      expect(okRes.json()).toEqual({ status: 'ok' })

      const signInRes = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ username: 'admin', password: 'secret' }),
      })
      expect(signInRes.statusCode).toBe(200)
      const setCookies = signInRes.headers['set-cookie']
      expect(Array.isArray(setCookies)).toBe(true)
      expect((setCookies as string[]).length).toBe(2)

      // 验证码挑战端点在未配置 CaptchaService 时返回 stub 放行提示
      const challengeRes = await app.inject({ method: 'GET', url: '/api/auth/captcha/challenge' })
      expect(challengeRes.statusCode).toBe(200)
      expect(challengeRes.json()).toMatchObject({ provider: 'stub' })
    } finally {
      await close()
    }
  })

  it('连续登录失败达到阈值后锁定并写入 login_logs（缺 Redis 时走进程内兜底）', async () => {
    const { app, close } = await buildTestApp({ liveAuth: true })
    try {
      const payload = JSON.stringify({ username: 'lockout_probe', password: 'bad' })
      const runFailedAttempts = async (remaining: number): Promise<void> => {
        if (remaining <= 0) {
          return
        }
        const failed = await app.inject({
          method: 'POST',
          url: '/api/auth/sign-in/username',
          headers: { 'content-type': 'application/json' },
          payload,
        })
        expect(failed.statusCode).toBe(401)
        await runFailedAttempts(remaining - 1)
      }
      await runFailedAttempts(5)

      const locked = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { 'content-type': 'application/json' },
        payload,
      })
      expect(locked.statusCode).toBe(429)
      expect(locked.json()).toMatchObject({ code: 'ACCOUNT_LOCKED' })

      const logs = await harness.pg.query<{ event_type: string }>(
        `SELECT event_type FROM login_logs WHERE username = 'lockout_probe' ORDER BY created_at ASC`,
      )
      const eventTypes = logs.rows.map((row) => row.event_type)
      expect(eventTypes).toContain('login_failed')
      expect(eventTypes).toContain('account_locked')
    } finally {
      await close()
    }
  })

  it('强制改密闸门仅放行 auth/me 与 auth/changePassword', async () => {
    const { app, close } = await buildTestApp({ includeAuthz: true })
    const pgDb = drizzle({ client: harness.pg })
    const adminUserId = '0195b4e2-0000-7000-8000-000000000201'
    const headers = {
      origin: 'http://localhost:5173',
      cookie: 'better-auth.session_token=session-cookie-ok',
      'content-type': 'application/json',
    }
    try {
      await pgDb.update(users).set({ mustChangePassword: true }).where(eq(users.id, adminUserId))
      const flagCheck = await harness.pg.query<{ must_change_password: boolean }>(
        `SELECT must_change_password FROM "user" WHERE id = $1`,
        [adminUserId],
      )
      expect(flagCheck.rows[0]?.must_change_password).toBe(true)

      const blocked = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/params/list',
        headers,
        payload: JSON.stringify({}),
      })
      expect(blocked.statusCode).toBe(403)
      expect(blocked.json()).toMatchObject({ json: { code: 'PASSWORD_CHANGE_REQUIRED' } })

      const allowed = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/auth/me',
        headers,
        payload: JSON.stringify({}),
      })
      expect(allowed.statusCode).toBe(200)
    } finally {
      await pgDb.update(users).set({ mustChangePassword: false }).where(eq(users.id, adminUserId))
      await close()
    }
  })

  it('根级 CORS 归一化白名单结尾斜杠，提前响应的预检也有独立请求跟踪', async () => {
    // 浏览器 Origin 头从不带结尾 `/`，白名单必须归一化后再交给 @fastify/cors
    const { app, close } = await buildTestApp({
      env: {
        ...env,
        ADMIN_ORIGIN: 'https://admin.example.test/',
        APP_PUBLIC_URL: 'https://app.example.test/',
      },
    })
    try {
      const adminRes = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://admin.example.test' },
      })
      expect(adminRes.statusCode).toBe(200)
      expect(adminRes.headers['access-control-allow-origin']).toBe('https://admin.example.test')

      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/api/rpc/admin/auth/me',
        headers: { origin: 'https://admin.example.test', 'access-control-request-method': 'POST' },
      })
      expect(preflight.statusCode).toBe(204)
      expect(preflight.headers['access-control-allow-origin']).toBe('https://admin.example.test')
      const traceId = preflight.headers['x-trace-id']
      expect(traceId).toBeTruthy()
      expect(emittedEvents.filter((event) => event.traceId === traceId)).toEqual([
        expect.objectContaining({ method: 'OPTIONS', statusCode: 204 }),
      ])

      const publicRes = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://app.example.test' },
      })
      expect(publicRes.headers['access-control-allow-origin']).toBe('https://app.example.test')

      // 非白名单来源不得回显 allow-origin
      const deniedRes = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://evil.example.test' },
      })
      expect(deniedRes.headers['access-control-allow-origin']).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('trustProxy=loopback 精确剥离伪造 X-Forwarded-For（防限流绕过）', async () => {
    const { app, close } = await buildTestApp()
    app.get('/__whoami-ip', async (request) => ({ ip: request.ip }))
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/__whoami-ip',
        headers: {
          'x-forwarded-for': '1.2.3.4, 203.0.113.9',
        },
      })
      expect(res.statusCode).toBe(200)
      // APP_TRUST_PROXY=loopback 仅信任紧邻后端的 loopback 反代，客户端伪造的最左侧 1.2.3.4 必须被忽略
      expect(res.json()).toEqual({ ip: '203.0.113.9' })
    } finally {
      await close()
    }
  })

  it('插件 openapi + docs：开放 REST 仅认 Bearer，Scalar 展示管理端 RPC', async () => {
    const { app, close } = await buildTestApp()
    try {
      // 1. 公开 OpenAPI 路由直读 PGlite 种子数据
      const publicParamsRes = await app.inject({ method: 'GET', url: '/api/v1/public/params' })
      expect(publicParamsRes.statusCode).toBe(200)
      expect(publicParamsRes.json()).toEqual({
        items: [{ key: 'sys.site_name', value: 'Verluma 管理平台', valueType: 'string' }],
      })
      const publicPage = await app.inject({
        method: 'GET',
        url: '/api/v1/public/params?limit=1&cursor=sys.site_name',
      })
      expect(publicPage.statusCode).toBe(200)
      expect(publicPage.json()).toEqual({ items: [] })
      const startupParamsRes = await app.inject({
        method: 'POST',
        url: '/api/rpc/public/params/startup',
        headers: { 'content-type': 'application/json' },
        payload: {},
      })
      expect(startupParamsRes.statusCode).toBe(200)
      expect(startupParamsRes.json()).toEqual({ json: { siteName: 'Verluma 管理平台' } })

      const publicDictRes = await app.inject({
        method: 'GET',
        url: '/api/v1/public/dicts/record_status',
      })
      expect(publicDictRes.statusCode).toBe(200)
      expect(publicDictRes.json()).toMatchObject({
        code: 'record_status',
        name: '通用启停状态',
      })

      // 2. /api/v1/client/* 剥离 Cookie：仅带 Cookie 必须 401，带 Bearer 必须 200
      const cookieOnlyRes = await app.inject({
        method: 'GET',
        url: '/api/v1/client/auth/me',
        headers: { cookie: 'better-auth.session_token=session-cookie-ok' },
      })
      expect(cookieOnlyRes.statusCode).toBe(401)
      expect(cookieOnlyRes.json()).toMatchObject({
        code: 'UNAUTHORIZED',
        traceId: expect.any(String),
      })

      const bearerRes = await app.inject({
        method: 'GET',
        url: '/api/v1/client/auth/me',
        headers: {
          authorization: 'Bearer bearer-token-ok',
          cookie: 'better-auth.session_token=session-cookie-ok',
        },
      })
      expect(bearerRes.statusCode).toBe(200)
      expect(bearerRes.json()).toMatchObject({
        user: { email: 'member@verluma.dev', name: '研发成员' },
      })

      // 3. 严禁通过 OpenAPI 导出 /api/v1/admin/*
      const adminRestRes = await app.inject({ method: 'GET', url: '/api/v1/admin/auth/me' })
      expect(adminRestRes.statusCode).toBe(404)

      // 4. 非生产环境 Scalar /doc 与 /spec.json 正常提供，且 spec 绝不含 /admin
      const specRes = await app.inject({ method: 'GET', url: '/spec.json' })
      expect(specRes.statusCode).toBe(200)
      const specJson = specRes.json() as { paths: Record<string, unknown> }
      const pathKeys = Object.keys(specJson.paths)
      expect(pathKeys.some((p) => p.includes('/admin'))).toBe(false)
      expect(pathKeys.length).toBeGreaterThan(0)

      const docRes = await app.inject({ method: 'GET', url: '/doc' })
      expect(docRes.statusCode).toBe(200)
      expect(docRes.body).toContain('Verluma API 文档')

      // 5. 每个开放作用域独立快照只含自身路径，绝不含 /admin
      await Promise.all(
        OPENAPI_CONTRACT_SCOPES.map(async (scope) => {
          const scopedSpecRes = await app.inject({ method: 'GET', url: `/spec/${scope}.json` })
          expect(scopedSpecRes.statusCode).toBe(200)
          const scopedSpec = scopedSpecRes.json() as { paths: Record<string, unknown> }
          const scopedPaths = Object.keys(scopedSpec.paths)
          expect(scopedPaths.length, `${scope} 独立快照不得为空`).toBeGreaterThan(0)
          expect(
            scopedPaths.every((p) => p === `/${scope}` || p.startsWith(`/${scope}/`)),
            `${scope} 独立快照只能包含自身作用域路径`,
          ).toBe(true)
          expect(
            scopedPaths.some((p) => p.includes('/admin')),
            '独立快照不得泄漏 /admin',
          ).toBe(false)
        }),
      )

      // 6. 管理端文档使用实际 RPC 路径、请求格式和响应格式
      const adminSpecRes = await app.inject({ method: 'GET', url: '/spec/admin.json' })
      expect(adminSpecRes.statusCode).toBe(200)
      const adminSpec = adminSpecRes.json()
      for (const { route } of collectAuditedRoutes(adminContract)) {
        expect(adminSpec.paths).toHaveProperty([`/admin/${route.replace('.', '/')}`, 'post'])
      }
      expect(adminSpec).toMatchObject({
        openapi: '3.1.0',
        servers: [{ url: '/api/rpc' }],
        components: {
          schemas: {
            Permission: {
              enum: ALL_PERMISSIONS,
              'x-enum-descriptions': {
                'dict:read': '查询字典与字典项',
                'dict:write': '新增、编辑与删除字典',
              },
            },
          },
        },
        paths: {
          '/admin/auth/me': {
            post: {
              description: '权限：`self`',
              responses: {
                '200': {
                  content: {
                    'application/json': {
                      schema: {
                        properties: {
                          json: {
                            properties: {
                              permissions: { items: { $ref: '#/components/schemas/Permission' } },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '/admin/auth/presignAvatarUpload': {
            post: {
              requestBody: {
                content: {
                  'application/json': { schema: { required: ['json'] } },
                },
              },
              responses: {
                '200': {
                  content: { 'application/json': { schema: { required: ['json'] } } },
                },
              },
            },
          },
        },
      })

      // 7. Better Auth OpenAPI schema 可被 Scalar sources 消费
      const authSpecRes = await app.inject({
        method: 'GET',
        url: '/api/auth/open-api/generate-schema',
      })
      expect(authSpecRes.statusCode).toBe(200)
      const authSpec = authSpecRes.json() as { openapi: string; paths: Record<string, unknown> }
      expect(authSpec.openapi).toMatch(/^3\.1\./)
      expect(Object.keys(authSpec.paths).length).toBeGreaterThan(0)

      // 8. /doc 的 Scalar sources 配置包含全部快照，且不内联 content 冲突字段
      const decodedDoc = docRes.body.replaceAll('\\u002F', '/')
      expect(decodedDoc).toContain('/spec.json')
      expect(decodedDoc).toContain('/spec/admin.json')
      expect(decodedDoc).toContain('/spec/client.json')
      expect(decodedDoc).toContain('/spec/public.json')
      expect(decodedDoc).toContain('/api/auth/open-api/generate-schema')
      expect(docRes.body).not.toContain('"content":')
    } finally {
      await close()
    }
  })

  it('插件 openapi：SmartCoercionHandlerPlugin 自动强转 GET QueryString 分页整数与布尔参数', async () => {
    const CoercionInputSchema = createOffsetQuerySchema(['createdAt', 'key'], {
      sortBy: 'key',
      sortOrder: 'asc',
    }).extend({
      isPublic: z.boolean().optional(),
    })

    const probeContract = {
      probe: publicProcedure
        .meta(
          contractRoute({
            method: 'GET',
            path: '/coercion-probe',
            summary: 'QueryString 强转探测路由',
          }),
        )
        .input(CoercionInputSchema)
        .output(CoercionInputSchema),
    }

    const probeImpl = implement(probeContract).$context<AppRouterContext>()
    const probeRouter = probeImpl.router({
      probe: probeImpl.probe.handler(({ input }) => input),
    })

    const { app, close } = await buildTestApp({ extraPublicRouter: { coercionProbe: probeRouter } })
    try {
      const okRes = await app.inject({
        method: 'GET',
        url: '/api/v1/public/coercion-probe?page=2&pageSize=15&isPublic=false&sortOrder=desc&keyword=hello',
      })
      expect(okRes.statusCode).toBe(200)
      expect(okRes.json()).toEqual({
        page: 2,
        pageSize: 15,
        sortBy: 'key',
        sortOrder: 'desc',
        keyword: 'hello',
        isPublic: false,
      })

      const invalidRes = await app.inject({
        method: 'GET',
        url: '/api/v1/public/coercion-probe?page=not-a-number',
      })
      expect(invalidRes.statusCode).toBe(400)
      expect(invalidRes.json()).toMatchObject({
        code: 'VALIDATION_ERROR',
        issues: expect.any(Array),
        traceId: expect.any(String),
      })
    } finally {
      await close()
    }
  })

  it('输出校验失败时 OpenAPI 与 RPC 均返回 500 且不暴露字段路径或内部值', async () => {
    const contract = {
      probe: publicProcedure
        .meta(contractRoute({ method: 'GET', path: '/output-probe', summary: '输出校验探针' }))
        .output(z.object({ internalField: z.string().min(40) })),
    }
    const impl = implement(contract).$context<AppRouterContext>()
    const probeRouter = impl.router({
      probe: impl.probe.handler(() => ({ internalField: 'internal-output-value' })),
    })
    const { app, close } = await buildTestApp({ extraPublicRouter: { outputProbe: probeRouter } })
    try {
      const responses = [
        await app.inject({ method: 'GET', url: '/api/v1/public/output-probe' }),
        await app.inject({
          method: 'POST',
          url: '/api/rpc/public/outputProbe/probe',
          payload: {},
        }),
      ]
      for (const response of responses) {
        expect(response.statusCode).toBe(500)
        expect(response.body).toContain('INTERNAL_SERVER_ERROR')
        expect(response.body).not.toContain('issues')
        expect(response.body).not.toContain('internalField')
        expect(response.body).not.toContain('internal-output-value')
      }
    } finally {
      await close()
    }
  })

  it.skipIf(!postgresUrl)(
    '客户端取消 RPC 后，PostgreSQL 停止慢查询并归还原连接',
    async () => {
      const contract = {
        list: publicProcedure
          .meta(contractRoute({ method: 'POST', path: '/cancel-probe', summary: '查询取消探针' }))
          .input(z.object({ slow: z.boolean() }))
          .output(z.array(z.object({ pid: z.number() }))),
      }
      const impl = implement(contract).$context<AppRouterContext>()
      const pgRuntime = ManagedRuntime.make(DbService.layerPostgres(postgresUrl, { max: 1 }))
      const monitor = postgres(postgresUrl, { max: 1, connect_timeout: 3 })
      const controller = new AbortController()
      try {
        const db = await pgRuntime.runPromise(DbService)
        const probe = impl.router({
          list: impl.list.handler(
            handlerGen(function* ({ input }) {
              return yield* db.executeRows<{ pid: number }>(
                input.slow
                  ? sql`SELECT pg_backend_pid() AS pid FROM pg_sleep(15)`
                  : sql`SELECT pg_backend_pid() AS pid`,
              )
            }),
          ),
        })
        const { app, close } = await buildTestApp({ extraPublicRouter: { cancelProbe: probe } })
        try {
          const origin = await app.listen({ host: '127.0.0.1', port: 0 })
          const client = createORPCClient<RouterClient<typeof probe>>(
            new RPCLink({ origin, url: '/api/rpc/public/cancelProbe' }),
          )
          const initial = await client.list({ slow: false }, { signal: AbortSignal.timeout(3_000) })
          const pid = initial[0]?.pid
          if (pid === undefined) {
            throw new Error('取消探针未返回 PostgreSQL 会话 PID')
          }

          // 通过独立连接确认 SQL 已进入执行阶段，再模拟前端放弃旧请求。
          const activeSleeper = () => monitor`
          SELECT pid FROM pg_stat_activity
          WHERE pid = ${pid} AND state = 'active' AND wait_event = 'PgSleep'
        `
          const cancellation = client.list({ slow: true }, { signal: controller.signal }).then(
            () => undefined,
            (error: unknown) => error,
          )
          try {
            await vi.waitFor(async () => expect(await activeSleeper()).toHaveLength(1), {
              timeout: 3_000,
            })
          } finally {
            controller.abort()
          }
          expect(await cancellation).toMatchObject({ name: 'AbortError' })

          await vi.waitFor(async () => expect(await activeSleeper()).toHaveLength(0), {
            timeout: 3_000,
          })
          await expect(
            client.list({ slow: false }, { signal: AbortSignal.timeout(3_000) }),
          ).resolves.toEqual([{ pid }])
        } finally {
          await close()
        }
      } finally {
        await Promise.all([pgRuntime.dispose(), monitor.end({ timeout: 1 })])
      }
    },
    25_000,
  )

  it('插件 rpc + mcp：RPC CSRF、RequestLimit 413、CORS exposedHeaders 与官方 MCP 工具', async () => {
    const spans = new InMemorySpanExporter()
    const { app, close } = await buildTestApp({ maxBodySize: 128, spans })
    try {
      // 1. Cookie RPC 跨站 Origin 必须 403 拦截
      const evilOriginRes = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/auth/me',
        headers: {
          origin: 'https://evil.example.com',
          cookie: 'better-auth.session_token=session-cookie-ok',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({}),
      })
      expect(evilOriginRes.statusCode).toBe(403)

      // 2. 可信 Origin + Cookie RPC 正常放行，且 CORS 暴露 3 个关键响应头
      const okRpcRes = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/auth/me',
        headers: {
          origin: 'http://localhost:5173',
          cookie: 'better-auth.session_token=session-cookie-ok',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({}),
      })
      expect(okRpcRes.statusCode).toBe(200)
      expect(okRpcRes.headers['access-control-expose-headers']).toContain('X-Trace-Id')
      expect(okRpcRes.headers['access-control-expose-headers']).toContain('Standard-Server')
      expect(okRpcRes.headers['access-control-expose-headers']).toContain('Content-Disposition')

      // 3. RequestLimitHandlerPlugin 拦截超限请求体返回 413
      const hugeRes = await app.inject({
        method: 'POST',
        url: '/api/rpc/public/params/list',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ padding: 'x'.repeat(256) }),
      })
      expect(hugeRes.statusCode).toBe(413)

      // 4. 公开 MCP 没有独立事件流或可终止的会话，POST 仍受 Fastify 原始字节上限约束。
      const probes = await Promise.all([
        app.inject({ method: 'GET', url: '/api/mcp', headers: { accept: 'text/event-stream' } }),
        app.inject({ method: 'DELETE', url: '/api/mcp' }),
      ])
      for (const probe of probes) {
        expect(probe.statusCode).toBe(405)
        expect(probe.headers.allow).toBe('POST')
      }
      const listPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const jsonOnly = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        payload: listPayload,
      })
      expect(jsonOnly.statusCode).toBe(406)
      const oversized = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: listPayload.padEnd(129),
      })
      expect(oversized.statusCode).toBe(413)

      // 5. 官方 MCP transport 暴露只读演示工具（同源 Contract 三端输出）
      const mcpListRes = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: listPayload.padEnd(128),
      })
      expect(mcpListRes.statusCode).toBe(200)
      expect(mcpListRes.headers['content-type']).toContain('text/event-stream')
      const listBody = parseMcpJsonRpc(mcpListRes.body) as {
        result: { tools: Array<{ name: string }> }
      }
      expect(listBody.result.tools.map((tool) => tool.name).toSorted()).toEqual([
        'dicts_getByCode',
        'params_list',
        'params_startup',
      ])

      const mcpCallRes = await app.inject({
        method: 'POST',
        url: '/api/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'params_list', arguments: {} },
        }),
      })
      expect(mcpCallRes.statusCode).toBe(200)
      const mcpEvent = emittedEvents.find(
        (event) => event.traceId === mcpCallRes.headers['x-trace-id'],
      )
      const mcpSpans = spans
        .getFinishedSpans()
        .filter((span) => span.spanContext().traceId === mcpEvent?.otelTraceId)
      const handler = mcpSpans.find((span) => span.name === 'rpc.handler')!
      const query = mcpSpans.find((span) => span.name === 'params.listPublic')!
      expect(handler.parentSpanContext?.spanId).toBe(mcpEvent?.otelSpanId)
      expect(query.parentSpanContext?.spanId).toBe(handler.spanContext().spanId)
      expect(JSON.stringify(parseMcpJsonRpc(mcpCallRes.body))).toContain('Verluma 管理平台')
    } finally {
      await close()
    }
  })

  it('MCP Apps：公开字典工具引用 HTML 资源并保留公开查询边界', async () => {
    const { app, close } = await buildTestApp()
    try {
      async function mcp(method: string, params?: object) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/mcp',
          headers: { accept: 'application/json, text/event-stream' },
          payload: { jsonrpc: '2.0', id: 1, method, params },
        })
        expect(response.statusCode).toBe(200)
        return parseMcpJsonRpc(response.body).result
      }

      const uri = 'ui://verluma/public-dict.html'
      const mimeType = 'text/html;profile=mcp-app'
      expect(await mcp('tools/list')).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'dicts_getByCode', _meta: { ui: { resourceUri: uri } } }),
        ]),
      })
      expect(await mcp('resources/read', { uri })).toMatchObject({
        contents: [{ uri, mimeType, text: expect.stringContaining('ui/initialize') }],
      })
      expect(
        await mcp('tools/call', { name: 'dicts_getByCode', arguments: { code: 'record_status' } }),
      ).toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('通用启停状态') }],
        structuredContent: {
          code: 'record_status',
          items: expect.arrayContaining([
            expect.objectContaining({ value: 'active', label: '启用' }),
          ]),
        },
      })
      const privateResult = await mcp('tools/call', {
        name: 'dicts_getByCode',
        arguments: { code: 'data_scope' },
      })
      expect(privateResult).toMatchObject({ isError: true })
      expect(privateResult).not.toHaveProperty('structuredContent')
    } finally {
      await close()
    }
  })

  it('MCP Elicitation：补充公开字典编码，可拒绝并保留公开范围', async () => {
    const { app, close } = await buildTestApp()
    try {
      async function lookup(inputResponses?: object, supportsForm = true) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/mcp',
          headers: {
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': 'tools/call',
            'mcp-name': 'dicts_getByCode',
          },
          payload: {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'dicts_getByCode',
              arguments: {},
              inputResponses,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': supportsForm
                  ? { elicitation: { form: {} } }
                  : {},
              },
            },
          },
        })
        expect(response.statusCode).toBe(200)
        return response.json()
      }
      expect(await lookup()).toMatchObject({
        result: {
          resultType: 'input_required',
          inputRequests: { dictCode: { method: 'elicitation/create', params: { mode: 'form' } } },
        },
      })
      expect(
        await lookup({ dictCode: { action: 'accept', content: { code: 'record_status' } } }),
      ).toMatchObject({ result: { structuredContent: { code: 'record_status' } } })
      expect(
        await lookup({ dictCode: { action: 'accept', content: { code: 'data_scope' } } }),
      ).toMatchObject({ result: { isError: true } })
      expect(await lookup({ dictCode: { action: 'decline' } })).toMatchObject({
        result: { isError: true, content: [{ text: '已取消字典查询。' }] },
      })
      expect(await lookup(undefined, false)).toMatchObject({ result: { isError: true } })
    } finally {
      await close()
    }
  })

  it('A2A：发现、Bearer 授权、提交重放、导出任务结果与取消边界', async () => {
    const { app, close, a2aRuntime, stubHatchet, wideEventSink } = await buildTestApp({
      includeAuthz: true,
      includeA2aExport: true,
    })
    try {
      const card = await app.inject({ url: '/.well-known/agent-card.json' })
      expect(card.statusCode).toBe(200)
      expect(card.json().supportedInterfaces).toEqual([
        {
          url: 'http://localhost:3000/api/a2a',
          protocolBinding: 'HTTP+JSON',
          protocolVersion: '1.0',
        },
      ])
      const admin = { authorization: 'Bearer bearer-admin-ok', 'a2a-version': '1.0' }
      async function submit(
        headers: Record<string, string>,
        messageId = 'dict-export',
        returnImmediately?: boolean,
      ) {
        return app.inject({
          method: 'POST',
          url: '/api/a2a/message:send',
          headers: { ...headers, 'content-type': 'application/a2a+json' },
          payload: JSON.stringify({
            ...(returnImmediately !== undefined && { configuration: { returnImmediately } }),
            message: {
              role: 'ROLE_USER',
              messageId,
              parts: [{ data: { action: 'export-dicts-csv' } }],
            },
          }),
        })
      }
      expect((await submit({ cookie: 'session=session-cookie-ok' })).statusCode).toBe(401)
      const jobs = () => harness.pg.query('select id from export_jobs order by id')
      const before = await jobs()
      try {
        vi.stubEnv('NODE_ENV', 'development')
        vi.stubEnv('VERLUMA_TRANSFER_BUDGET', '')
        const unavailable = await submit(admin, 'unavailable')
        expect(unavailable.statusCode).toBe(503)
        expect(unavailable.json()).toMatchObject({ error: { status: 'UNAVAILABLE' } })
        expect((await jobs()).rows).toEqual(before.rows)
        expect(stubHatchet.controller.enqueued).toHaveLength(0)
      } finally {
        vi.unstubAllEnvs()
      }
      const created = await submit(admin, 'dict-export', true)
      expect(created.statusCode).toBe(200)
      const task = created.json().task as { id: string; status: { state: string } }
      expect(task.status.state).toBe('TASK_STATE_SUBMITTED')
      expect((await submit(admin, 'dict-export', true)).json().task.id).toBe(task.id)
      expect(stubHatchet.controller.enqueued).toMatchObject([
        { taskName: A2A_EXPORT_FILE_TASK, input: { exportJobId: task.id } },
      ])

      const url = `/api/a2a/tasks/${task.id}`
      expect((await app.inject({ url, headers: admin })).json()).toMatchObject(task)
      const cancelled = await app.inject({ method: 'POST', url: `${url}:cancel`, headers: admin })
      expect(cancelled.json()).toMatchObject({
        error: { details: [{ reason: 'TASK_NOT_CANCELABLE' }] },
      })
      expect(
        (await app.inject({ url, headers: { authorization: 'Bearer bearer-token-ok' } }))
          .statusCode,
      ).toBe(403)

      // 省略 returnImmediately 时，重复提交等待原任务，并在工作流完成后交付文件。
      const hub = await a2aRuntime!.runPromise(SseHubService)
      const waiting = submit(admin)
      await vi.waitFor(() => expect(hub.getStats().totalConnections).toBe(1), { timeout: 3000 })
      const workerResult = await a2aRuntime!.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const hatchet = yield* HatchetService
            yield* hatchet.startWorker({
              workerName: 'a2a-export-test',
              tasks: createExportHatchetTasks(),
              runtime: a2aRuntime!,
              wideEventSink,
            })
            return yield* Effect.promise(() =>
              stubHatchet.controller.executeRegisteredTask(
                A2A_EXPORT_FILE_TASK,
                stubHatchet.controller.enqueued[0]!.input,
              ),
            )
          }),
        ),
      )
      expect(workerResult.outcome).toBe('succeeded')
      await vi.waitFor(() => expect(hub.getStats().totalConnections).toBe(0), { timeout: 3000 })
      const waited = await waiting
      expect(waited.statusCode).toBe(200)
      expect(waited.json().task).toMatchObject({
        id: task.id,
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ parts: [{ mediaType: 'text/csv', url: expect.any(String) }] }],
      })
      const replayed = await submit(admin, 'dict-export', false)
      expect(replayed.json().task).toMatchObject({
        id: task.id,
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [{ artifactId: waited.json().task.artifacts[0].artifactId }],
      })
      expect(hub.getStats().totalConnections).toBe(0)
      expect(stubHatchet.controller.enqueued).toHaveLength(1)
      const completed = await app.inject({ url, headers: admin })
      expect(completed.statusCode).toBe(200)
      expect(completed.json()).toMatchObject({
        id: task.id,
        status: { state: 'TASK_STATE_COMPLETED' },
        artifacts: [
          {
            parts: [
              {
                mediaType: 'text/csv',
                url: expect.stringContaining('https://storage.verluma.local'),
              },
            ],
          },
        ],
      })
      expect(completed.headers['cache-control']).toBe('no-store')

      const second = await submit(admin, 'dict-export-next', true)
      expect(second.statusCode).toBe(200)
      const firstPage = await app.inject({ url: '/api/a2a/tasks?pageSize=1', headers: admin })
      expect(firstPage.statusCode).toBe(200)
      expect(firstPage.json()).toMatchObject({
        tasks: [{ id: expect.any(String) }],
        nextPageToken: expect.any(String),
        totalSize: 2,
      })
      const next = firstPage.json().nextPageToken as string
      expect(next).not.toBe('')
      expect(firstPage.json().tasks[0]).not.toHaveProperty('artifacts')
      const secondPage = await app.inject({
        url: `/api/a2a/tasks?pageSize=1&pageToken=${next}`,
        headers: admin,
      })
      expect(secondPage.json()).toMatchObject({ nextPageToken: '', totalSize: 2 })
      expect([firstPage.json().tasks[0].id, secondPage.json().tasks[0].id]).toEqual(
        expect.arrayContaining([task.id, second.json().task.id]),
      )
      const withArtifacts = await app.inject({
        url: '/api/a2a/tasks?status=TASK_STATE_COMPLETED&includeArtifacts=true',
        headers: admin,
      })
      expect(withArtifacts.json()).toMatchObject({
        tasks: [{ id: task.id, artifacts: [{ parts: [{ mediaType: 'text/csv' }] }] }],
        totalSize: 1,
      })
      const singleQueries = emittedEvents.find(
        (event) => event.traceId === withArtifacts.headers['x-trace-id'],
      )?.dbQueries
      expect(singleQueries).toBeGreaterThan(0)

      const secondId = second.json().task.id
      const result = await a2aRuntime!.runPromise(
        executeExportJob({ exportJobId: secondId, protocolVersion: 1 }, 'test-run'),
      )
      expect(result.outcome).toBe('succeeded')
      const both = await app.inject({
        url: '/api/a2a/tasks?status=TASK_STATE_COMPLETED&includeArtifacts=true',
        headers: admin,
      })
      expect(both.json()).toMatchObject({
        tasks: expect.arrayContaining([
          expect.objectContaining({
            id: task.id,
            artifacts: [
              expect.objectContaining({ artifactId: completed.json().artifacts[0].artifactId }),
            ],
          }),
          expect.objectContaining({
            id: secondId,
            artifacts: [expect.objectContaining({ artifactId: result.resourceId })],
          }),
        ]),
        totalSize: 2,
      })
      const batchQueries = emittedEvents.find(
        (event) => event.traceId === both.headers['x-trace-id'],
      )?.dbQueries
      expect(batchQueries).toBe(singleQueries)
      await harness.pg.query('UPDATE resources SET deleted_at = now() WHERE id = $1', [
        result.resourceId,
      ])
      const deletedArtifact = await app.inject({
        url: '/api/a2a/tasks?includeArtifacts=true',
        headers: admin,
      })
      expect(deletedArtifact.statusCode).toBe(200)
      expect(deletedArtifact.json().tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: secondId, artifacts: [] }),
          expect.objectContaining({
            id: task.id,
            artifacts: [
              expect.objectContaining({ artifactId: completed.json().artifacts[0].artifactId }),
            ],
          }),
        ]),
      )
    } finally {
      await close()
    }
  })

  it('A2A 等待超时、断连和账号停用都释放订阅，原消息重试不重复派发', async () => {
    const { app, close, a2aRuntime, stubHatchet } = await buildTestApp({
      includeAuthz: true,
      includeA2aExport: true,
    })
    const hub = await a2aRuntime!.runPromise(SseHubService)
    const connections = (count: number) =>
      vi.waitFor(() => expect(hub.getStats().totalConnections).toBe(count), { timeout: 3000 })
    const url = '/api/a2a/message:send'
    const headers = {
      authorization: 'Bearer bearer-admin-ok',
      'content-type': 'application/a2a+json',
    }
    const payload = JSON.stringify({
      configuration: { returnImmediately: false },
      message: {
        role: 'ROLE_USER',
        messageId: 'dict-export-wait',
        parts: [{ data: { action: 'export-dicts-csv' } }],
      },
    })
    try {
      const origin = await app.listen({ host: '127.0.0.1', port: 0 })
      const controller = new AbortController()
      const request = fetch(origin + url, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      })
      await connections(1)
      controller.abort()
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
      await connections(0)

      const submit = async () => app.inject({ method: 'POST', url, headers, payload })
      const timeout = AbortSignal.timeout.bind(AbortSignal)
      const deadline = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => timeout(ms === 25_000 ? 1 : ms))
      try {
        const expired = await submit()
        expect(expired.statusCode).toBe(504)
        expect(expired.json().error.status).toBe('DEADLINE_EXCEEDED')
        await connections(0)
      } finally {
        deadline.mockRestore()
      }

      const revoked = submit()
      await connections(1)
      const db = drizzle({ client: harness.pg })
      const self = eq(users.id, SEED_IDS.userSuperAdmin)
      await db.update(users).set({ status: 'disabled' }).where(self)
      try {
        const input = A2A_EXPORT_FILE_TASK_DESC.inputSchema.parse(
          stubHatchet.controller.enqueued[0]!.input,
        )
        const job = await a2aRuntime!.runPromiseExit(executeExportJob(input, 'disabled-user'))
        expect(job._tag).toBe('Failure')
        await connections(0)
        expect((await revoked).statusCode).toBe(403)
      } finally {
        await db.update(users).set({ status: 'active' }).where(self)
      }
      const failed = (await submit()).json().task
      expect(failed.status.state).toBe('TASK_STATE_FAILED')
      expect(failed).not.toHaveProperty('artifacts')
      await connections(0)
      expect(stubHatchet.controller.enqueued).toHaveLength(1)
    } finally {
      await close()
    }
  })

  it('插件 webhook：保留原始字节体，并输出 WideEvent', async () => {
    const webhookCalls: Array<{ provider: string; rawText: string }> = []
    const { app, close } = await buildTestApp({ webhookCalls })
    try {
      const rawPayload = '{"event":"example.created","value":100}'
      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/provider-a',
        headers: { 'content-type': 'application/json' },
        payload: rawPayload,
      })
      expect(res.statusCode).toBe(200)
      expect(res.body).toBe('success')
      expect(webhookCalls).toEqual([{ provider: 'provider-a', rawText: rawPayload }])
      expect(emittedEvents.length).toBeGreaterThan(0)
    } finally {
      await close()
    }
  })

  it('插件 errors：未命中路由与框架层异常统一收敛为 ERROR_CATALOG 信封且不泄漏内部信息', async () => {
    const { app, close } = await buildTestApp()
    // 在 ready 之前注册一条必定抛错的探测路由，用于验证根级 setErrorHandler
    app.get('/__boom', async () => {
      throw new Error('内部异常细节严禁外泄')
    })

    try {
      const notFoundRes = await app.inject({ method: 'GET', url: '/no-such-route' })
      expect(notFoundRes.statusCode).toBe(404)
      expect(notFoundRes.json()).toMatchObject({
        code: 'NOT_FOUND',
        traceId: expect.any(String),
      })
      expect(notFoundRes.json()).toMatchObject({ message: expect.stringContaining('接口') })

      const boomRes = await app.inject({ method: 'GET', url: '/__boom' })
      expect(boomRes.statusCode).toBe(500)
      expect(boomRes.json()).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        traceId: expect.any(String),
      })
      expect(boomRes.body).not.toContain('内部异常细节严禁外泄')
    } finally {
      await close()
    }
  })

  it('插件 sse：未登录 401；建连收到 connected；hub.publish 推送事件可被客户端收到', async () => {
    const { app, runtime, close } = await buildTestApp()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const unauthorized = await app.inject({
        method: 'GET',
        url: '/api/events/stream',
        headers: { accept: 'text/event-stream' },
      })
      expect(unauthorized.statusCode).toBe(401)
      expect(unauthorized.headers['content-type']).toContain('application/json')
      expect(unauthorized.json()).toMatchObject({
        code: 'UNAUTHORIZED',
        traceId: expect.any(String),
      })

      const context = await Effect.runPromise(runtime.contextEffect)
      const hub = Context.get(context, SseHubService)

      await app.listen({ port: 0, host: '127.0.0.1' })
      const address = app.server.address()
      if (typeof address !== 'object' || address === null) {
        throw new Error('测试服务器未返回监听地址')
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/api/events/stream`, {
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=session-cookie-ok',
        },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      if (!response.body) {
        throw new Error('SSE 响应缺少可读流')
      }
      reader = response.body.getReader()
      const decoder = new TextDecoder()

      const connected = await readSseUntil(
        reader,
        (buffer) => buffer.includes('event: connected'),
        decoder,
      )
      expect(connected).toContain('event: connected')
      expect(connected).toContain('"userId":"0195b4e2-0000-7000-8000-000000000201"')

      await Effect.runPromise(
        hub.publish('0195b4e2-0000-7000-8000-000000000201', {
          event: 'export.ready',
          data: { fileId: 'export-1' },
        }),
      )
      const received = await readSseUntil(
        reader,
        (buffer) => buffer.includes('event: export.ready'),
        decoder,
        connected,
      )
      expect(received).toContain('event: export.ready')
      expect(received).toContain('"fileId":"export-1"')

      await Effect.runPromise(hub.disconnectUser('0195b4e2-0000-7000-8000-000000000201'))
    } finally {
      if (reader) {
        // oxlint-disable-next-line verluma/no-empty-catch -- 流可能已随强踢断开，仍须执行后续服务清理。
        await reader.cancel().catch(() => undefined)
      }
      await close()
    }
  })

  it('Fiber 边界收口：runtime.context 只在启动解析一次、public/404/缺凭证零会话查询、宽事件走同步单调 Clock 与 emitSync', async () => {
    // 故意让墙钟每次倒退 10 秒（模拟 NTP 回拨），而单调时钟每次前进 25ms，验证耗时只依赖单调时钟
    let wallMs = 1_700_000_100_000
    let monoNanos = 500_000_000_000n
    const fakeClock: Clock.Clock = {
      currentTimeMillisUnsafe: () => {
        wallMs -= 10_000
        return wallMs
      },
      currentTimeMillis: Effect.sync(() => {
        wallMs -= 10_000
        return wallMs
      }),
      monotonicTimeNanosUnsafe: () => {
        monoNanos += 25_000_000n
        return monoNanos
      },
      monotonicTimeNanos: Effect.sync(() => {
        monoNanos += 25_000_000n
        return monoNanos
      }),
      currentTimeNanosUnsafe: () => BigInt(wallMs) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(wallMs) * 1_000_000n),
      sleep: () => Effect.void,
    }

    const runtimeLayer = Layer.mergeAll(
      harness.dbLayer,
      SseHubService.layer({ subscribeBroadcast: false }),
      Layer.succeed(Clock.Clock, fakeClock),
    )
    const dbRuntime = ManagedRuntime.make(runtimeLayer)

    let contextCalls = 0
    const trackedRuntime = {
      context: () => {
        contextCalls += 1
        return dbRuntime.context()
      },
    }

    const baseAuth = await Effect.runPromise(
      Effect.provide(
        AuthService,
        authLayerStub({
          sessionsByCookie: {
            'session-cookie-ok': {
              sessionId: 'sess-cookie-1',
              userId: '0195b4e2-0000-7000-8000-000000000201',
              email: 'admin@verluma.dev',
              name: '系统超管',
              expiresAt: '2099-12-31T23:59:59Z',
            },
          },
          sessionsByBearer: {
            'bearer-token-ok': {
              sessionId: 'sess-bearer-1',
              userId: '0195b4e2-0000-7000-8000-000000000202',
              email: 'member@verluma.dev',
              name: '研发成员',
              expiresAt: '2099-12-31T23:59:59Z',
            },
          },
        }),
      ),
    )

    let sessionLookups = 0
    const trackedAuth = {
      handler: baseAuth.handler,
      hasCredential: baseAuth.hasCredential,
      getSession: (headers: Headers) => {
        sessionLookups += 1
        return baseAuth.getSession(headers)
      },
      getSessionBearerOnly: (headers: Headers) => {
        sessionLookups += 1
        return baseAuth.getSessionBearerOnly(headers)
      },
    }

    const syncEmitted: WideEventPayload[] = []
    let asyncEmitCalls = 0
    const syncSink = WideEventSink.of({
      emit: (event) =>
        Effect.sync(() => {
          asyncEmitCalls += 1
          syncEmitted.push(event)
        }),
      emitSync: (event) => {
        syncEmitted.push(event)
      },
    })

    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const app = await createHttpApp({
      env,
      health,
      wideEventSink: syncSink,
      auth: trackedAuth,
      effectRuntime: trackedRuntime,
      routers: createAppRouters(),
    })

    try {
      // 启动阶段仅调用一次 runtime.context()
      expect(contextCalls).toBe(1)

      // 1. public 路由、404 路由、无凭证头、Bearer 端点仅带 Cookie 均不触发 getSession*
      const pubRes = await app.inject({ method: 'GET', url: '/api/v1/public/params' })
      expect(pubRes.statusCode).toBe(200)

      const notFoundRes = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/no-such-route',
        headers: {
          origin: 'http://localhost:5173',
          cookie: 'better-auth.session_token=session-cookie-ok',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({}),
      })
      expect(notFoundRes.statusCode).toBe(404)

      const noCredRes = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/auth/me',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json',
        },
        payload: JSON.stringify({}),
      })
      expect(noCredRes.statusCode).toBe(401)

      const cookieOnBearerRes = await app.inject({
        method: 'GET',
        url: '/api/v1/client/auth/me',
        headers: { cookie: 'better-auth.session_token=session-cookie-ok' },
      })
      expect(cookieOnBearerRes.statusCode).toBe(401)

      expect(sessionLookups).toBe(0)

      // 2. 合法已认证请求才进入延迟身份解析（单次查询）
      const authRes = await app.inject({
        method: 'GET',
        url: '/api/v1/client/auth/me',
        headers: { authorization: 'Bearer bearer-token-ok' },
      })
      expect(authRes.statusCode).toBe(200)
      expect(sessionLookups).toBe(1)

      // 3. 全程未再次调用 runtime.context()，且所有宽事件均经 emitSync 同步写出、durationMs 由假 Clock 精确控制为 25ms
      expect(contextCalls).toBe(1)
      expect(asyncEmitCalls).toBe(0)
      expect(syncEmitted.length).toBe(5)
      expect(syncEmitted.every((ev) => ev.durationMs === 25)).toBe(true)
    } finally {
      await app.close()
      await dbRuntime.dispose()
    }
  })

  it('requireAuthMiddleware 绕过拦截器直调 router 时的兜底校验（未登录 401 / 禁用 403 / 正常放行）', async () => {
    const routers = createAppRouters()
    const baseContext = await Effect.runPromise(Layer.build(harness.dbLayer).pipe(Effect.scoped))

    const makeDirectCtx = (user: AppRouterContext['requestContext']['user']) =>
      createOrpcEffectContextFromBase(baseContext, {
        requestContext: {
          traceId: 'trace-direct-mw',
          ipAddress: '127.0.0.1',
          userAgent: 'vitest',
          authMode: 'cookie',
          sessionId: user ? 'sess-direct-1' : null,
          user,
        },
      }) as AppRouterContext

    // 1. 未登录（user: null）抛标准 ORPCError UNAUTHORIZED
    await expect(
      call(routers.admin.auth.me, undefined, { context: makeDirectCtx(null) }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      data: { traceId: 'trace-direct-mw' },
    })

    // 2. 禁用账号抛标准 ORPCError ACCOUNT_DISABLED
    const disabledErr = await call(routers.admin.auth.me, undefined, {
      context: makeDirectCtx({
        id: '0195b4e2-0000-7000-8000-000000000202',
        email: 'member@verluma.dev',
        name: '研发成员',
        departmentId: null,
        isSuperAdmin: false,
        isDisabled: true,
        roles: [],
      }),
    }).catch((err: unknown) => err)
    expect(disabledErr).toBeInstanceOf(ORPCError)
    expect((disabledErr as ORPCError<string, unknown>).code).toBe('ACCOUNT_DISABLED')

    // 3. 活跃主体自动注入 CurrentActor 并成功执行 handler
    const meResult = await call(routers.admin.auth.me, undefined, {
      context: makeDirectCtx({
        id: '0195b4e2-0000-7000-8000-000000000202',
        email: 'member@verluma.dev',
        name: '研发成员',
        departmentId: null,
        isSuperAdmin: false,
        isDisabled: false,
        roles: [],
      }),
    })
    expect(meResult).toMatchObject({
      user: { email: 'member@verluma.dev', name: '研发成员' },
    })
  })

  it('业务 RPC 将滑动续期的持久 Cookie 返回给浏览器', async () => {
    const { app, runtime, sessionStore, close } = await buildTestApp({
      liveAuth: true,
      includeAuthz: true,
    })
    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { origin: env.ADMIN_ORIGIN },
        payload: { username: 'member', password: 'VerlumaMember!2026', rememberMe: true },
      })
      expect(login.statusCode).toBe(200)
      const cookie = login.cookies.find((item) => item.name.endsWith('session_token'))!
      const token = login.json<{ token: string }>().token
      const nowMs = await runtime.runPromise(Clock.currentTimeMillis)
      const shortExpiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 86_400_000)
      await harness.pg.query('UPDATE "session" SET expires_at = $1 WHERE token = $2', [
        shortExpiresAt.toString(),
        token,
      ])

      const result = await app.inject({
        method: 'POST',
        url: '/api/rpc/admin/auth/me',
        headers: { origin: env.ADMIN_ORIGIN, cookie: cookie.name + '=' + cookie.value },
        payload: {},
      })
      expect(result.statusCode).toBe(200)
      expect(result.cookies.find((item) => item.name === cookie.name)?.maxAge).toBe(7 * 86400)
      const renewed = await runtime.runPromise(sessionStore!.findSessionByToken(token))
      expect(renewed?.session.expiresAt.epochMilliseconds).toBeGreaterThan(
        shortExpiresAt.epochMilliseconds,
      )
    } finally {
      await close()
    }
  })

  it('30 字符用户名与 1000 字符 UA 写入登录日志后，审计列表仍可正常返回 200', async () => {
    const { app, close } = await buildTestApp({ liveAuth: true })
    try {
      const longUsername = 'a'.repeat(30)
      const longUserAgent = 'V'.repeat(1_000)
      const signInRes = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: {
          'content-type': 'application/json',
          'user-agent': longUserAgent,
        },
        payload: JSON.stringify({ username: longUsername, password: 'bad' }),
      })
      expect(signInRes.statusCode).toBe(401)

      // RPC 通路的 POST 原始体解析由独立插件负责，此处直接调用 `admin.auditLogs.listLoginLogs`
      // 契约处理器，聚焦验证超长字段截断后 Zod 输出校验不再 500。
      const routers = createAppRouters()
      const baseContext = await Effect.runPromise(Layer.build(harness.dbLayer).pipe(Effect.scoped))
      const directContext = createOrpcEffectContextFromBase(baseContext, {
        requestContext: {
          traceId: 'trace-login-log-truncation',
          ipAddress: '127.0.0.1',
          userAgent: 'vitest',
          authMode: 'cookie',
          sessionId: 'sess-log-truncation',
          user: {
            id: '0195b4e2-0000-7000-8000-000000000201',
            email: 'admin@verluma.dev',
            name: '系统超管',
            departmentId: '0195b4e2-0000-7000-8000-000000000001',
            isSuperAdmin: true,
            isDisabled: false,
            roles: [],
          },
        },
      }) as AppRouterContext
      const page = await call(
        routers.admin.auditLogs.listLoginLogs,
        { page: 1, pageSize: 20 },
        { context: directContext },
      )
      const target = page.items.find((item) => item.username.startsWith('aaaa'))
      expect(target?.username.length).toBe(30)
      expect(target?.userAgent?.length).toBe(512)
    } finally {
      await close()
    }
  })

  it('live Better Auth 已禁用用户名探测与 update-user 内置端点（404）', async () => {
    const { app, close } = await buildTestApp({ liveAuth: true })
    try {
      const usernameProbe = await app.inject({
        method: 'POST',
        url: '/api/auth/is-username-available',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ username: 'admin' }),
      })
      expect(usernameProbe.statusCode).toBe(404)

      const updateUser = await app.inject({
        method: 'POST',
        url: '/api/auth/update-user',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ name: '被篡改名称' }),
      })
      expect(updateUser.statusCode).toBe(404)
    } finally {
      await close()
    }
  })

  it('mustChangePassword 用户连接 /api/events/stream 必须 403 PASSWORD_CHANGE_REQUIRED', async () => {
    const { app, close } = await buildTestApp()
    const pgDb = drizzle({ client: harness.pg })
    const adminUserId = '0195b4e2-0000-7000-8000-000000000201'
    try {
      await pgDb.update(users).set({ mustChangePassword: true }).where(eq(users.id, adminUserId))
      const res = await app.inject({
        method: 'GET',
        url: '/api/events/stream',
        headers: {
          accept: 'text/event-stream',
          cookie: 'better-auth.session_token=session-cookie-ok',
        },
      })
      expect(res.statusCode).toBe(403)
      expect(res.json()).toMatchObject({ code: 'PASSWORD_CHANGE_REQUIRED' })
    } finally {
      await pgDb.update(users).set({ mustChangePassword: false }).where(eq(users.id, adminUserId))
      await close()
    }
  })
})
