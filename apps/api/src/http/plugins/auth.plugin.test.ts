import { createHmac, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import process from 'node:process'

import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Context, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { adminRouter as paramsRouter } from '#features/params/router'
import { AuditService } from '#infra/audit.layer'
import { BETTER_AUTH_CLIENT_IP_HEADER } from '#infra/auth-hooks'
import { AuthService } from '#infra/auth.layer'
import { AuthzService, type AuthzServiceShape } from '#infra/authz.layer'
import { CaptchaService, type CapChallenge } from '#infra/captcha.layer'
import { DbService } from '#infra/db.layer'
import { parseEnv } from '#infra/env'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { SseHubService } from '#shared/sse-hub'
import { solveCapChallenge } from '#testing/cap-solver'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { instantToDate } from '@verluma/db/columns'
import { loginLogs, users, params, twoFactors, passkeys } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

import { authPlugin } from './auth.plugin.ts'
import { rpcPlugin } from './rpc.plugin.ts'

const testRedisUrl = process.env.VERLUMA_AUTH_TEST_REDIS_URL
const origin = 'http://localhost:3000'
const admin = { username: 'admin', password: 'VerlumaAdmin!2026' }
const member = { username: 'member', password: 'VerlumaMember!2026' }
const adminId = '0195b4e2-0000-7000-8000-000000000201'
const testSecret = 'test-only-secret-at-least-32-characters-long'

function signDeviceProof(key: KeyObject, challenge: string, publicKey?: KeyObject) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = encode({
    alg: 'ES256',
    typ: 'dbsc+jwt',
    ...(publicKey && { jwk: publicKey.export({ format: 'jwk' }) }),
  })
  const payload = encode({ jti: challenge })
  const proof = Buffer.from(`${header}.${payload}`)
  const signature = sign('sha256', proof, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  return `${proof.toString()}.${signature}`
}

// 按验证器应用的标准流程从 otpauth URI 生成六位 TOTP。
async function authenticatorCode(uri: string) {
  const secret = new URL(uri).searchParams.get('secret')!
  const bits = Array.from(secret, (char) =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0'),
  ).join('')
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(
    BigInt(Math.floor((await Effect.runPromise(Clock.currentTimeMillis)) / 30000)),
  )
  const digest = createHmac('sha1', key).update(counter).digest()
  const value = digest.readUInt32BE(digest[digest.length - 1]! & 15) & 0x7fffffff
  return String(value % 1000000).padStart(6, '0')
}

describe('真实 Better Auth 登录、二次验证和会话撤销', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    const db = drizzle({ client: harness.pg })
    await seedDatabase(db)
    await db.update(users).set({ email: null, emailVerified: false }).where(eq(users.id, adminId))
  })
  afterAll(() => harness.close())
  async function build(captcha = false, useDbsc = false) {
    const authOrigin = useDbsc ? 'https://admin.example.test' : origin
    const baseClock = Context.get(Context.empty(), Clock.Clock)
    let nowOffset = 0
    const redisLayer = testRedisUrl ? RedisService.layerLive(testRedisUrl) : redisLayerStub()
    const clockLayer = Layer.succeed(Clock.Clock, {
      currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + nowOffset,
      currentTimeMillis: baseClock.currentTimeMillis,
      currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
      currentTimeNanos: baseClock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: baseClock.monotonicTimeNanos,
      sleep: (duration) => baseClock.sleep(duration),
    })
    const sessionStoreLayer = SessionStoreService.layer.pipe(
      Layer.provide(Layer.merge(redisLayer, clockLayer)),
    )
    const services = Layer.mergeAll(
      redisLayer,
      sessionStoreLayer,
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      harness.dbLayer,
      AuthzService.layer,
      clockLayer,
      SseHubService.layer({ subscribeBroadcast: false }),
    )
    const deps = captcha
      ? Layer.merge(
          services,
          CaptchaService.layerCap({ count: 1, difficulty: 1 }).pipe(Layer.provide(redisLayer)),
        )
      : services
    const authLayer = AuthService.layerLive({
      NODE_ENV: 'test',
      APP_PUBLIC_URL: authOrigin,
      ADMIN_ORIGIN: authOrigin,
      BETTER_AUTH_URL: authOrigin,
      BETTER_AUTH_SECRET: testSecret,
      AUTH_DBSC_ENABLED: useDbsc,
    })
    const runtime = ManagedRuntime.make(authLayer.pipe(Layer.provideMerge(deps)))
    const context = await runtime.context()
    const hub = Context.get(context, SseHubService)
    const redis = Context.get(context, RedisService)
    const sessionStore = Context.get(context, SessionStoreService)
    const redisPrefix = `test:auth:${randomUUID()}:`
    if (redis.rawClient) {
      redis.rawClient.options.keyPrefix = redisPrefix
    }
    const authz: AuthzServiceShape = Context.get(context, AuthzService)
    const invalidate = vi.spyOn(authz, 'invalidateUserCache')
    const app = Fastify()
    app.addHook('onRequest', async (request, reply) => {
      reply.header('x-trace-id', request.id)
    })
    await app.register(authPlugin, {
      auth: Context.get(context, AuthService),
      publicUrl: authOrigin,
      baseContext: context,
    })
    const db = drizzle({ client: harness.pg })
    const post = (
      path: string,
      body: Record<string, unknown> = {},
      headers: Record<string, string> = {},
    ) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/' + path,
        headers: { origin: authOrigin, ...headers },
        payload: body,
      })
    const signIn = async (credentials = admin) => {
      const res = await post('sign-in/username', credentials)
      expect(res.statusCode).toBe(200)
      return { authorization: 'Bearer ' + res.headers['set-auth-token'] }
    }
    return {
      app,
      runtime,
      db,
      post,
      signIn,
      hub,
      redis,
      sessionStore,
      dbService: Context.get(context, DbService),
      listSessions: (userId: string) => runtime.runPromise(sessionStore.listUserSessions(userId)),
      invalidate,
      advanceClock: (ms: number) => {
        nowOffset += ms
      },
      resolve: (headers: Record<string, string>) =>
        runtime.runPromise(Context.get(context, AuthService).getSession(new Headers(headers))),
      resolveBearer: (headers: Record<string, string>) =>
        runtime.runPromise(
          Context.get(context, AuthService).getSessionBearerOnly(new Headers(headers)),
        ),
      failureCount: () =>
        runtime.runPromise(
          Context.get(context, RedisService).get('auth:login:fail:uid:' + adminId),
        ),
      close: async () => {
        await app.close()
        try {
          const client = redis.rawClient
          if (client) {
            let cursor = '0'
            do {
              // oxlint-disable-next-line no-await-in-loop -- 下一页游标由本页 SCAN 返回。
              const [next, keys] = await client.scan(cursor, 'MATCH', redisPrefix + '*')
              cursor = next
              if (keys.length) {
                // oxlint-disable-next-line no-await-in-loop -- 本页清理完成后再游标翻页，限制清理并发。
                await client.unlink(...keys.map((key) => key.slice(redisPrefix.length)))
              }
            } while (cursor !== '0')
          }
        } finally {
          await runtime.dispose()
        }
      },
    }
  }

  it('设备绑定限制 Cookie 和 Bearer，刷新要求原设备签名且同一挑战只能兑现一次', async () => {
    const { app, sessionStore, post, resolve, resolveBearer, advanceClock, close } = await build(
      false,
      true,
    )
    try {
      const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      const otherDevice = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      const login = await post('sign-in/username', admin)
      expect(login.statusCode).toBe(200)
      const registration = String(login.headers['secure-session-registration'])
      const registrationChallenge = /challenge="([^"]+)"/.exec(registration)?.[1]
      expect(registration).toContain('path="/api/auth/dbsc/register"')
      expect(registrationChallenge).toBeTruthy()
      const primary = login.cookies.find((cookie) => cookie.name.endsWith('.session_token'))
      const cookie = `${primary?.name}=${primary?.value}`
      const bearer = { authorization: 'Bearer ' + login.headers['set-auth-token'] }
      expect(await resolve({ cookie })).not.toBeNull()

      const register = await post(
        'dbsc/register',
        {},
        {
          cookie,
          'secure-session-response': signDeviceProof(
            keyPair.privateKey,
            registrationChallenge!,
            keyPair.publicKey,
          ),
        },
      )
      expect(register.statusCode).toBe(200)
      const sessionId: string = register.json().session_identifier
      const shortCookie = register.cookies.find((value) => value.name === '__Host-verluma-dbsc')
      const combined = `${cookie}; ${shortCookie?.name}=${shortCookie?.value}`
      expect(await resolve({ cookie: combined })).toMatchObject({ sessionId })
      expect(await resolve({ cookie })).toBeNull()
      expect(await resolveBearer({ ...bearer, cookie: combined })).toBeNull()
      const blocked = await app.inject({ url: '/api/auth/get-session', headers: bearer })
      expect(blocked.statusCode).toBe(401)

      advanceClock(301_000)
      expect(await resolve({ cookie: combined })).toBeNull()
      const refreshHeaders = { 'sec-secure-session-id': sessionId }
      const challengeResponse = await post('dbsc/refresh', {}, refreshHeaders)
      expect(challengeResponse.statusCode).toBe(403)
      const challenge = /^"([^"]+)"/.exec(
        String(challengeResponse.headers['secure-session-challenge']),
      )?.[1]
      expect(challenge).toBeTruthy()
      const wrong = await post(
        'dbsc/refresh',
        {},
        {
          ...refreshHeaders,
          'secure-session-response': signDeviceProof(otherDevice.privateKey, challenge!),
        },
      )
      expect(wrong.statusCode).toBe(403)
      const signed = {
        ...refreshHeaders,
        'secure-session-response': signDeviceProof(keyPair.privateKey, challenge!),
      }
      const refreshed = await post('dbsc/refresh', {}, signed)
      expect(refreshed.statusCode).toBe(200)
      const renewed = refreshed.cookies.find((value) => value.name === '__Host-verluma-dbsc')
      const fresh = `${cookie}; ${renewed?.name}=${renewed?.value}`
      expect(await resolve({ cookie: fresh })).toMatchObject({ sessionId })
      expect((await post('dbsc/refresh', {}, signed)).statusCode).toBe(403)

      await Effect.runPromise(sessionStore.revokeSessionById(sessionId))
      expect(await resolve({ cookie: fresh })).toBeNull()
      expect((await post('dbsc/refresh', {}, refreshHeaders)).json()).toMatchObject({
        continue: false,
      })
    } finally {
      await close()
    }
  })

  it('真实 HTTP 请求体读完后仍能完成认证并签发会话', async () => {
    const ctx = await build()
    try {
      const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 })
      const response = await fetch(address + '/api/auth/sign-in/username', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(admin),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('set-auth-token')).toBeTruthy()
      const session = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/get-session',
        headers: { authorization: 'Bearer ' + response.headers.get('set-auth-token') },
      })
      expect(session.json()?.user).toMatchObject({ username: 'admin', email: null })
    } finally {
      await ctx.close()
    }
  })

  it('仅用户名登录可用，严格校验媒体类型和标识', async () => {
    const { app, post, close } = await build()
    try {
      await Promise.all(
        ['application/x-www-form-urlencoded', 'text/plain'].map(async (media) => {
          const response = await app.inject({
            method: 'POST',
            url: '/api/auth/sign-in/username',
            headers: { origin, 'content-type': media },
            payload: 'username=admin&password=wrong',
          })
          expect(response.statusCode).toBe(415)
        }),
      )
      expect((await post('sign-in/username', { password: 'wrong' })).statusCode).toBe(400)
      expect(
        (await post('sign-in/username', { username: 'bad@name', password: 'wrong' })).statusCode,
      ).toBe(400)
      expect(
        (await post('sign-in/email', { email: 'admin@verluma.dev', password: admin.password }))
          .statusCode,
      ).toBe(404)
      const malformed = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { origin, 'content-type': 'application/json' },
        payload: '{',
      })
      expect(malformed.statusCode).toBe(400)
    } finally {
      await close()
    }
  })

  it('动态阈值按用户共享计数，成功登录清零后从头计数', async () => {
    const { post, db, close } = await build()
    const key = 'sys.login_max_failures'
    const [config] = await db.select().from(params).where(eq(params.key, key))
    try {
      await db.update(params).set({ value: '2' }).where(eq(params.key, key))
      const fail = () => post('sign-in/username', { username: 'admin', password: 'wrong' })
      expect((await fail()).statusCode).toBe(401)
      expect((await post('sign-in/username', admin)).statusCode).toBe(200)
      expect((await fail()).statusCode).toBe(401)
      expect((await fail()).statusCode).toBe(401)
      const locked = await post('sign-in/username', admin)
      expect(locked.statusCode).toBe(429)
      expect(locked.json()).toMatchObject({ code: 'ACCOUNT_LOCKED' })
      expect(
        await db.select().from(loginLogs).where(eq(loginLogs.eventType, 'account_locked')),
      ).toContainEqual(expect.objectContaining({ userId: adminId, username: admin.username }))
    } finally {
      if (config) {
        await db.update(params).set({ value: config.value }).where(eq(params.key, key))
      }
      await close()
    }
  })

  it('Redis 无法核实锁定状态时即使密码正确也拒绝创建会话', async () => {
    const { post, listSessions, redis, close } = await build()
    const before = await listSessions(adminId)
    const get = vi
      .spyOn(redis, 'get')
      .mockReturnValue(Effect.fail(appError('INTERNAL_SERVER_ERROR')))
    try {
      const response = await post('sign-in/username', admin)
      expect(response.statusCode).toBe(503)
      expect(response.headers['set-auth-token']).toBeUndefined()
      get.mockRestore()
      const after = await listSessions(adminId)
      expect(after.map(({ session }) => session.id)).toEqual(
        before.map(({ session }) => session.id),
      )
    } finally {
      get.mockRestore()
      await close()
    }
  })

  it('登录前查询用户失败时返回 503，保留锁定计数且不签发会话', async () => {
    const { post, listSessions, dbService, failureCount, close } = await build()
    try {
      expect((await post('sign-in/username', { ...admin, password: 'wrong' })).statusCode).toBe(401)
      const previous = await listSessions(adminId)
      const lookup = vi.spyOn(dbService, 'use')
      try {
        lookup.mockReturnValueOnce(Effect.fail(appError('INTERNAL_SERVER_ERROR')))
        const response = await post('sign-in/username', admin)
        expect(response.statusCode).toBe(503)
        expect(response.json()).toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
        expect(response.headers['set-auth-token']).toBeUndefined()
        expect(await failureCount()).toBe('1')
        expect(await listSessions(adminId)).toEqual(previous)
      } finally {
        lookup.mockRestore()
      }
    } finally {
      await close()
    }
  })

  it('参数管理端拒绝写入非法登录阈值和时长，保留数据库原值', async () => {
    const { app, runtime, db, signIn, close } = await build()
    try {
      const context = await runtime.context()
      await app.register(rpcPlugin, {
        auth: Context.get(context, AuthService),
        effectRuntime: runtime,
        env: parseEnv({
          NODE_ENV: 'test',
          ADMIN_ORIGIN: origin,
          APP_PUBLIC_URL: origin,
          BETTER_AUTH_URL: origin,
          BETTER_AUTH_SECRET: testSecret,
          DATABASE_URL: 'postgres://localhost/test',
          REDIS_URL: testRedisUrl ?? 'redis://localhost',
          S3_ENDPOINT: origin,
          S3_BUCKET: 'test',
          S3_ACCESS_KEY_ID: 'test',
          S3_SECRET_ACCESS_KEY: 'test',
          OTEL_EXPORTER_OTLP_ENDPOINT: origin,
        }),
        maxBodySize: 65536,
        routers: { admin: { params: paramsRouter }, client: {}, public: {} },
      })
      const headers = await signIn()
      await Promise.all(
        ['sys.login_max_failures', 'sys.login_lock_minutes'].map(async (key) => {
          const read = () => db.select().from(params).where(eq(params.key, key))
          const [original] = await read()
          const update = (json: Record<string, unknown>) =>
            app.inject({
              method: 'POST',
              url: '/api/rpc/admin/params/update',
              headers,
              payload: { json: { id: original!.id, ...json } },
            })
          const responses = await Promise.all([
            update({ value: '5x' }),
            update({ valueType: 'string' }),
          ])
          for (const response of responses) {
            expect(response.statusCode).toBe(422)
            expect(response.json().json.code).toBe('INVALID_PARAM_VALUE')
          }
          expect(await read()).toEqual([original])
        }),
      )
    } finally {
      await close()
    }
  })

  it('登录参数损坏时阻止签发且保留失败计数', async () => {
    const { post, db, listSessions, failureCount, close } = await build()
    const key = eq(params.key, 'sys.login_max_failures')
    const [original] = await db.select().from(params).where(key)
    try {
      expect((await post('sign-in/username', { ...admin, password: 'wrong' })).statusCode).toBe(401)
      const previous = await listSessions(adminId)
      await db.update(params).set({ value: '5x' }).where(key)
      const response = await post('sign-in/username', admin)
      expect(response.statusCode).toBe(503)
      expect(await failureCount()).toBe('1')
      expect(await listSessions(adminId)).toEqual(previous)
    } finally {
      await db.update(params).set({ value: original!.value }).where(key)
      await close()
    }
  })

  it('参数查库故障返回 503，缺行时使用默认阈值', async () => {
    const { post, db, listSessions, failureCount, close } = await build()
    const key = eq(params.key, 'sys.login_max_failures')
    const [original] = await db.delete(params).where(key).returning()
    try {
      const previous = await listSessions(adminId)
      const fail = () => post('sign-in/username', { ...admin, password: 'wrong' })
      // 使真实参数查询失败，用户与会话表仍可读写。
      await harness.pg.exec('ALTER TABLE params RENAME TO unavailable_params')
      try {
        expect((await post('sign-in/username', admin)).statusCode).toBe(503)
        expect(await failureCount()).toBeNull()
        expect(await listSessions(adminId)).toEqual(previous)
      } finally {
        await harness.pg.exec('ALTER TABLE unavailable_params RENAME TO params')
      }
      const failures = await Promise.all(Array.from({ length: 5 }, fail))
      expect(failures.map((response) => response.statusCode)).toEqual([401, 401, 401, 401, 401])
      expect((await post('sign-in/username', admin)).statusCode).toBe(429)
      expect(await failureCount()).toBe('5')
    } finally {
      await db.insert(params).values(original!)
      await close()
    }
  })

  it.runIf(testRedisUrl)('真实 Redis 计数与锁同时过期，写入异常返回 503', async () => {
    const { post, listSessions, redis, close } = await build()
    const client = redis.rawClient!
    const subject = 'uid:' + adminId
    const failKey = 'auth:login:fail:' + subject
    const lockKey = 'auth:login:lock:' + subject
    const fail = () => post('sign-in/username', { ...admin, password: 'wrong' })
    try {
      const previous = await listSessions(adminId)
      await client.lpush(lockKey, 'invalid')
      expect((await post('sign-in/username', admin)).statusCode).toBe(503)
      expect(await client.lrange(lockKey, 0, -1)).toEqual(['invalid'])
      expect(await client.get(failKey)).toBeNull()
      await client.del(lockKey)
      await client.set(failKey, 'invalid')
      expect((await fail()).statusCode).toBe(503)
      expect(await client.mget(failKey, lockKey)).toEqual(['invalid', null])
      await client.set(failKey, '3')
      expect((await Promise.all([fail(), fail()])).map((r) => r.statusCode)).toEqual([401, 401])
      expect((await post('sign-in/username', admin)).statusCode).toBe(429)
      expect(await client.mget(failKey, lockKey)).toEqual(['5', '5'])
      for (const ttl of await Promise.all([client.ttl(failKey), client.ttl(lockKey)])) {
        expect(ttl).toBeGreaterThan(0)
        expect(ttl).toBeLessThanOrEqual(900)
      }
      expect(await listSessions(adminId)).toEqual(previous)
    } finally {
      await close()
    }
  })

  it('登录成功后锁定计数清理故障仍保留会话和成功审计', async () => {
    const { post, db, sessionStore, redis, failureCount, close } = await build()
    try {
      expect((await post('sign-in/username', { ...admin, password: 'wrong' })).statusCode).toBe(401)
      using cleanup = vi
        .spyOn(redis, 'del')
        .mockReturnValueOnce(Effect.fail(appError('INTERNAL_SERVER_ERROR')))
      const login = await post('sign-in/username', admin)
      expect(cleanup).toHaveBeenCalled()
      expect(login.statusCode).toBe(200)
      expect(
        await Effect.runPromise(sessionStore.findSessionByToken(login.json().token)),
      ).not.toBeNull()
      expect(
        await db
          .select()
          .from(loginLogs)
          .where(eq(loginLogs.traceId, String(login.headers['x-trace-id']))),
      ).toContainEqual(expect.objectContaining({ eventType: 'login_success' }))
      expect(await failureCount()).toBe('1')
    } finally {
      await close()
    }
  })

  it.each(['有效', '会话撤销', '强制改密', '账号禁用'] as const)(
    '通行密钥写入时复核%s状态',
    async (state) => {
      const { app, post, db, sessionStore, close } = await build()
      const byUser = eq(passkeys.userId, adminId)
      const originalQuery = harness.pg.query.bind(harness.pg)
      let verificationSpy: { mockRestore(): void } | undefined
      try {
        const login = await post('sign-in/username', admin)
        expect(login.statusCode).toBe(200)
        const token = login.cookies.find((cookie) => cookie.name.endsWith('.session_token'))!
        const cookie = token.name + '=' + token.value
        const options = await app.inject({
          url: '/api/auth/passkey/generate-register-options',
          headers: { cookie, origin },
        })
        expect(options.statusCode).toBe(200)
        const challenge = options.cookies.map((entry) => entry.name + '=' + entry.value).join('; ')
        const original = await db.select().from(passkeys).where(byUser)
        if (state === '会话撤销') {
          verificationSpy = vi.spyOn(harness.pg, 'query').mockImplementation((async (
            ...args: Parameters<typeof harness.pg.query>
          ) => {
            const result = await originalQuery(...args)
            if (typeof args[0] === 'string' && /delete from "verification"/i.test(args[0])) {
              await Effect.runPromise(sessionStore.revokeUserSessions(adminId))
            }
            return result
          }) as typeof harness.pg.query)
        } else {
          // 挑战核销发生在入口守卫之后。测试触发器在该边界提交预设的账号变更。
          const mutation = {
            有效: null,
            强制改密: 'UPDATE "user" SET must_change_password = TRUE WHERE id = target_user',
            账号禁用: `UPDATE "user" SET status = 'disabled' WHERE id = target_user`,
          }[state]
          if (mutation) {
            await harness.pg.exec(`
            CREATE FUNCTION change_registration_state() RETURNS trigger LANGUAGE plpgsql AS $$
            DECLARE target_user uuid := (OLD.value::jsonb #>> '{userData,id}')::uuid;
            BEGIN ${mutation}; RETURN OLD; END $$;
            CREATE TRIGGER change_registration_state AFTER DELETE ON verification
            FOR EACH ROW EXECUTE FUNCTION change_registration_state()
          `)
          }
        }
        // localhost、ES256 公钥及 UV/UP 标志的 WebAuthn none 证明，交由真实 SDK 解码验证。
        const credentialId = 'YXV0aC1yZWdpc3RyYXRpb24tdGVzdA'
        const response = await post(
          'passkey/verify-registration',
          {
            response: {
              type: 'public-key',
              id: credentialId,
              rawId: credentialId,
              response: {
                clientDataJSON: Buffer.from(
                  JSON.stringify({
                    type: 'webauthn.create',
                    origin,
                    challenge: options.json().challenge,
                  }),
                ).toString('base64url'),
                attestationObject:
                  'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViaSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2NFAAAAAAAAAAAAAAAAAAAAAAAAAAAAFmF1dGgtcmVnaXN0cmF0aW9uLXRlc3SlAQIDJiABIVggt1AjBopYUBlOSIeAhQfrGdw1Y_nKSVtJZfBrE353nQkiWCBnnfDtfvTZm7FgoQ9ckhZzYQvT-2TKxc6ay3LNFFH0Lw',
              },
              clientExtensionResults: {},
            },
          },
          { cookie: cookie + '; ' + challenge },
        )
        const expectedStatus = { 有效: 200, 会话撤销: 401, 强制改密: 403, 账号禁用: 403 }[state]
        expect(response.statusCode).toBe(expectedStatus)
        const persisted = await db
          .select({ credentialID: passkeys.credentialID })
          .from(passkeys)
          .where(byUser)
        const expectedIds = original.map((key) => key.credentialID)
        if (state === '有效') {
          expectedIds.push(credentialId)
        }
        expect(persisted.map((key) => key.credentialID).sort()).toEqual(expectedIds.sort())
      } finally {
        verificationSpy?.mockRestore()
        await harness.pg.exec(
          'DROP TRIGGER IF EXISTS change_registration_state ON verification; DROP FUNCTION IF EXISTS change_registration_state()',
        )
        await db
          .update(users)
          .set({ status: 'active', mustChangePassword: false })
          .where(eq(users.id, adminId))
        await db.delete(passkeys).where(byUser)
        await close()
      }
    },
  )

  it('签发时发现双因素设置已变更则要求重新登录', async () => {
    const { post, db, listSessions, close } = await build()
    try {
      const previous = await listSessions(adminId)
      const transaction = harness.pg.transaction.bind(harness.pg)
      using boundary = vi.spyOn(harness.pg, 'transaction').mockImplementationOnce(async (body) => {
        await db.update(users).set({ twoFactorEnabled: true }).where(eq(users.id, adminId))
        return transaction(body)
      })
      const login = await post('sign-in/username', admin)
      expect(boundary).toHaveBeenCalled()
      expect(login.statusCode).toBe(409)
      expect(login.headers['set-auth-token']).toBeUndefined()
      expect(await listSessions(adminId)).toEqual(previous)
    } finally {
      await db.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, adminId))
      await close()
    }
  })

  it('TOTP 确认冲突时保留旧会话、用户标志和待验证凭据', async () => {
    const { post, signIn, db, listSessions, invalidate, close } = await build()
    try {
      const headers = await signIn()
      const enabled = await post('two-factor/enable', { password: admin.password }, headers)
      expect(enabled.statusCode).toBe(200)
      const previous = await listSessions(adminId)
      const factors = () => db.select().from(twoFactors).where(eq(twoFactors.userId, adminId))
      const original = await factors()
      invalidate.mockClear()
      // 在 SDK 轮换会话前改变凭据版本，强制最后的条件更新产生冲突。
      await harness.pg.exec(`
        CREATE FUNCTION change_pending_secret() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN UPDATE two_factor SET secret = 'changed' WHERE user_id = NEW.id; RETURN NEW; END $$;
        CREATE TRIGGER change_secret AFTER UPDATE OF two_factor_enabled ON "user"
        FOR EACH ROW EXECUTE FUNCTION change_pending_secret()
      `)
      const response = await post(
        'two-factor/verify-totp',
        { code: await authenticatorCode(enabled.json().totpURI) },
        headers,
      )
      expect(response.statusCode).toBe(409)
      expect(response.headers['set-auth-token']).toBeUndefined()
      expect(invalidate).not.toHaveBeenCalled()
      expect(
        await db
          .select({ enabled: users.twoFactorEnabled })
          .from(users)
          .where(eq(users.id, adminId)),
      ).toEqual([{ enabled: false }])
      expect(await factors()).toEqual(original)
      expect(await listSessions(adminId)).toEqual(previous)
    } finally {
      await harness.pg.exec(
        'DROP TRIGGER IF EXISTS change_secret ON "user"; DROP FUNCTION IF EXISTS change_pending_secret()',
      )
      await db.delete(twoFactors).where(eq(twoFactors.userId, adminId))
      await db.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, adminId))
      await close()
    }
  })

  it('认证会话和登录审计均使用 Fastify 地址，覆盖客户端伪造的专用头', async () => {
    const { app, db, sessionStore, close } = await build()
    try {
      const clientIp = '198.51.100.40'
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        remoteAddress: clientIp,
        headers: {
          origin,
          [BETTER_AUTH_CLIENT_IP_HEADER]: '192.0.2.10',
          'x-real-ip': '192.0.2.11',
          'x-forwarded-for': '192.0.2.12',
          'user-agent': 'auth-test-trusted-ip',
        },
        payload: admin,
      })
      expect(response.statusCode).toBe(200)
      const session = await Effect.runPromise(
        sessionStore.findSessionByToken(response.json().token),
      )
      expect(session?.session.ipAddress).toBe(clientIp)
      const [log] = await db
        .select()
        .from(loginLogs)
        .where(eq(loginLogs.userAgent, 'auth-test-trusted-ip'))
      expect(log?.ipAddress).toBe(clientIp)
    } finally {
      await close()
    }
  })

  it('Cap.js 缺失、无效和重复核销拒绝，仅有效令牌放行', async () => {
    const { post, close } = await build(true)
    try {
      expect((await post('sign-in/username', admin)).statusCode).toBe(400)
      expect(
        (await post('sign-in/username', admin, { 'x-captcha-token': 'invalid' })).statusCode,
      ).toBe(400)
      const challenge = (await post('captcha/challenge')).json<CapChallenge>()
      const redeem = await post('captcha/redeem', {
        token: challenge.token,
        solutions: solveCapChallenge(challenge),
      })
      const headers = { 'x-captcha-token': redeem.json().token }
      expect((await post('sign-in/username', admin, headers)).statusCode).toBe(200)
      expect((await post('sign-in/username', admin, headers)).statusCode).toBe(400)
    } finally {
      await close()
    }
  })

  it('禁用账号拒绝登录并记录审计，采用 Fastify 的来源地址与跟踪号', async () => {
    const { post, db, listSessions, redis, close } = await build()
    try {
      const [disabled] = await db
        .update(users)
        .set({ status: 'disabled' })
        .where(eq(users.username, member.username))
        .returning({ id: users.id })
      const previous = await listSessions(disabled!.id)
      const res = await post('sign-in/username', member, {
        'user-agent': 'auth-test',
        'x-real-ip': '10.1.2.3',
      })
      expect(res.statusCode).toBe(401)
      expect(res.json()).toMatchObject({ code: 'INVALID_USERNAME_OR_PASSWORD' })
      const failures = await Promise.all(
        Array.from({ length: 4 }, () => post('sign-in/username', { ...member, password: 'wrong' })),
      )
      expect(failures.map((response) => response.statusCode)).toEqual([401, 401, 401, 401])
      expect(await Effect.runPromise(redis.get('auth:login:fail:uid:' + disabled!.id))).toBe('5')
      const locked = await post('sign-in/username', member)
      expect(locked.statusCode).toBe(429)
      expect(locked.json()).toMatchObject({ code: 'ACCOUNT_LOCKED' })
      expect(await listSessions(disabled!.id)).toEqual(previous)
      const logs = await db
        .select()
        .from(loginLogs)
        .where(eq(loginLogs.eventType, 'account_disabled'))
      expect(logs).toContainEqual(
        expect.objectContaining({
          username: member.username,
          ipAddress: '127.0.0.1',
          userAgent: 'auth-test',
          traceId: res.headers['x-trace-id'],
        }),
      )
    } finally {
      await db.update(users).set({ status: 'active' }).where(eq(users.username, member.username))
      await close()
    }
  })

  it('撤销指定、其他、全部会话及登出只断开对应 SSE', async () => {
    const { post, db, sessionStore, hub, close } = await build()
    const connect = async (credentials = admin) => {
      const res = await post('sign-in/username', credentials)
      expect(res.statusCode).toBe(200)
      const { token } = res.json<{ token: string }>()
      const record = await Effect.runPromise(sessionStore.findSessionByToken(token))
      expect(record).not.toBeNull()
      const disconnected = vi.fn<() => void>()
      expect(
        hub.subscribe(record!.session.userId, () => {}, {
          sessionId: record!.session.id,
          onDisconnect: disconnected,
        }),
      ).toBeTypeOf('function')
      return {
        token,
        headers: { authorization: 'Bearer ' + res.headers['set-auth-token'] },
        disconnected,
      }
    }
    try {
      const current = await connect()
      const target = await connect()
      const foreign = await connect(member)
      expect(
        (await post('revoke-session', { token: target.token }, foreign.headers)).statusCode,
      ).toBe(200)
      expect(target.disconnected).not.toHaveBeenCalled()
      expect(
        (await post('revoke-session', { token: target.token }, current.headers)).statusCode,
      ).toBe(200)
      expect(target.disconnected).toHaveBeenCalledTimes(1)
      const peer = await connect()
      expect((await post('revoke-other-sessions', {}, current.headers)).statusCode).toBe(200)
      expect(peer.disconnected).toHaveBeenCalledTimes(1)
      expect(current.disconnected).not.toHaveBeenCalled()
      const second = await connect()
      expect((await post('revoke-sessions', {}, current.headers)).statusCode).toBe(200)
      expect(current.disconnected).toHaveBeenCalledTimes(1)
      expect(second.disconnected).toHaveBeenCalledTimes(1)
      expect(foreign.disconnected).not.toHaveBeenCalled()
      const fresh = await connect()
      expect((await post('sign-out', {}, fresh.headers)).statusCode).toBe(200)
      expect(fresh.disconnected).toHaveBeenCalledTimes(1)
      expect(
        await db.select().from(loginLogs).where(eq(loginLogs.eventType, 'logout')),
      ).toContainEqual(expect.objectContaining({ userId: adminId }))
    } finally {
      await close()
    }
  })

  it.each([
    ['强制改密', 'PASSWORD_CHANGE_REQUIRED'],
    ['禁用', 'ACCOUNT_DISABLED'],
    ['软删除', 'ACCOUNT_DISABLED'],
  ] as const)('%s 状态禁止管理两步验证和列出通行密钥，仍可登出', async (state, code) => {
    const { app, db, post, close } = await build()
    const target = eq(users.id, adminId)
    try {
      const login = await post('sign-in/username', admin)
      expect(login.statusCode).toBe(200)
      const token = login.cookies.find((c) => c.name.endsWith('.session_token'))!
      const headers = { cookie: token.name + '=' + token.value }
      const factors = () => db.select().from(twoFactors).where(eq(twoFactors.userId, adminId))
      const original = await factors()
      const restricted = {
        mustChangePassword: state === '强制改密',
        status: state === '禁用' ? 'disabled' : 'active',
        deletedAt:
          state === '软删除' ? instantToDate(await Effect.runPromise(currentInstant)) : null,
      } as const
      await db.update(users).set(restricted).where(target)
      const routes = [
        'verify-backup-code',
        'enable',
        'get-totp-uri',
        'generate-backup-codes',
        'disable',
      ]
      const responses = await Promise.all([
        ...routes.map((route) =>
          post('two-factor/' + route, { password: admin.password, code: 'test' }, headers),
        ),
        app.inject({ method: 'GET', url: '/api/auth/passkey/list-user-passkeys', headers }),
      ])
      for (const response of responses) {
        expect(response.statusCode).toBe(403)
        expect(response.json()).toMatchObject({ code })
      }
      expect(await factors()).toEqual(original)
      expect((await post('sign-out', {}, headers)).statusCode).toBe(200)
    } finally {
      await db
        .update(users)
        .set({ mustChangePassword: false, status: 'active', deletedAt: null })
        .where(target)
      await close()
    }
  })

  it('TOTP 启用、备用码登录与关闭保留最终会话语义', async () => {
    const { signIn, post, db, sessionStore, invalidate, failureCount, close } = await build()
    const successes = () =>
      db.select().from(loginLogs).where(eq(loginLogs.eventType, 'login_success'))
    try {
      const current = await signIn()
      invalidate.mockReturnValueOnce(Effect.fail(appError('INTERNAL_SERVER_ERROR')))
      const enabled = await post('two-factor/enable', { password: admin.password }, current)
      expect(enabled.statusCode).toBe(200)
      expect(invalidate.mock.calls).toEqual([[adminId]])
      invalidate.mockClear()
      const { totpURI, backupCodes } = enabled.json()
      expect(backupCodes).toEqual(expect.arrayContaining([expect.any(String)]))
      expect(decodeURIComponent(new URL(totpURI).pathname)).toBe('/Verluma:admin')
      const invalidTotp = await post('two-factor/verify-totp', { code: 'invalid' }, current)
      expect(invalidTotp.statusCode).toBe(401)
      expect(invalidate).not.toHaveBeenCalled()
      const successesBeforeEnrollment = (await successes()).length
      const verified = await post(
        'two-factor/verify-totp',
        { code: await authenticatorCode(totpURI) },
        current,
      )
      expect(verified.statusCode).toBe(200)
      expect(await successes()).toHaveLength(successesBeforeEnrollment)
      expect(invalidate.mock.calls).toEqual([[adminId]])
      invalidate.mockClear()
      const rotated = { authorization: 'Bearer ' + verified.headers['set-auth-token'] }
      const invalidDisable = await post('two-factor/disable', { password: 'wrong' }, rotated)
      expect(invalidDisable.statusCode).toBe(400)
      expect(invalidate).not.toHaveBeenCalled()
      const before = (await successes()).length
      expect((await post('sign-in/username', { ...admin, password: 'wrong' })).statusCode).toBe(401)
      expect(await failureCount()).toBe('1')
      const selfCheck = await post(
        'two-factor/verify-backup-code',
        { code: backupCodes[1] },
        rotated,
      )
      expect(selfCheck.statusCode).toBe(200)
      expect(await successes()).toHaveLength(before)
      expect(await failureCount()).toBe('1')
      const factors = () => db.select().from(twoFactors).where(eq(twoFactors.userId, adminId))
      const beforeRotation = await factors()
      const rejectedRotation = await post(
        'two-factor/generate-backup-codes',
        { password: 'wrong' },
        rotated,
      )
      expect(rejectedRotation.statusCode).toBe(400)
      expect(await factors()).toEqual(beforeRotation)
      const rotation = await post(
        'two-factor/generate-backup-codes',
        { password: admin.password },
        rotated,
      )
      expect(rotation.statusCode).toBe(200)
      expect(rotation.headers['cache-control']).toBe('no-store')
      const replacements: string[] = rotation.json().backupCodes
      expect(replacements).toHaveLength(backupCodes.length)
      expect(replacements).not.toContain(backupCodes[0])
      expect(await factors()).not.toEqual(beforeRotation)
      const first = await post('sign-in/username', admin)
      expect(first.json()).toMatchObject({ twoFactorRedirect: true })
      expect(await successes()).toHaveLength(before)
      expect(await failureCount()).toBe('1')
      const cookie = first.cookies
        .filter((c) => c.value)
        .map((c) => c.name + '=' + c.value)
        .join('; ')
      const invalid = await post(
        'two-factor/verify-backup-code',
        { code: backupCodes[0] },
        { cookie },
      )
      expect(invalid.statusCode).toBe(401)
      expect(
        await db.select().from(loginLogs).where(eq(loginLogs.eventType, 'login_failed')),
      ).toContainEqual(expect.objectContaining({ failureReason: '两步验证码校验失败' }))
      // 驱动记录各事务实际执行的 SQL，核对第二步签发与用户共享锁使用同一连接。
      const statements: string[][] = []
      const transaction = harness.pg.transaction.bind(harness.pg)
      using trace = vi.spyOn(harness.pg, 'transaction').mockImplementation((body) =>
        transaction(async (tx) => {
          using queries = vi.spyOn(tx, 'query')
          try {
            return await body(tx)
          } finally {
            statements.push(queries.mock.calls.map(([sql]) => sql))
          }
        }),
      )
      await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, adminId))
      const final = await post(
        'two-factor/verify-backup-code',
        { code: replacements[0] },
        { cookie },
      )
      expect(final.statusCode).toBe(200)
      expect(trace).toHaveBeenCalled()
      const issuance = statements.find((batch) =>
        batch.some((sql) => /from "account".*for share/i.test(sql)),
      )
      expect(issuance?.[0]).toMatch(/from "user".*status.*deleted_at.*for share/i)
      await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, adminId))
      expect(await failureCount()).toBeNull()
      expect(await successes()).toHaveLength(before + 1)
      const challenge = await post('sign-in/username', admin)
      expect(challenge.statusCode).toBe(200)
      const totpLogin = await post(
        'two-factor/verify-totp',
        { code: await authenticatorCode(totpURI) },
        {
          cookie: challenge.cookies
            .filter((c) => c.value)
            .map((c) => c.name + '=' + c.value)
            .join('; '),
        },
      )
      expect(totpLogin.statusCode).toBe(200)
      expect(
        await Effect.runPromise(sessionStore.findSessionByToken(totpLogin.json().token)),
      ).not.toBeNull()
      expect(await successes()).toHaveLength(before + 2)
      invalidate.mockClear()
      expect(
        (
          await post(
            'two-factor/disable',
            { password: admin.password },
            { authorization: 'Bearer ' + final.headers['set-auth-token'] },
          )
        ).statusCode,
      ).toBe(200)
      expect(invalidate.mock.calls).toEqual([[adminId]])
    } finally {
      await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, adminId))
      await close()
    }
  })

  it('未认证 Bearer 传入 dbsc:session:<id> 不触发 DBSC 预言机且返回 null', async () => {
    const { app, post, sessionStore, close } = await build(false, true)
    try {
      const login = await post('sign-in/username', admin)
      expect(login.statusCode).toBe(200)
      const [sessionRecord] = await Effect.runPromise(sessionStore.listUserSessions(adminId))
      expect(sessionRecord).toBeDefined()
      await Effect.runPromise(
        sessionStore.bindDevice(sessionRecord!.session.id, '{"kty":"EC"}', 3_600),
      )

      const probe = await app.inject({
        method: 'GET',
        url: '/api/auth/get-session',
        headers: { authorization: `Bearer dbsc:session:${sessionRecord!.session.id}` },
      })
      expect(probe.statusCode).toBe(200)
      expect(probe.json()).toBeNull()
    } finally {
      await close()
    }
  })

  it('登录写 Redis 期间发生并发全量吊销时回滚刚签发会话并拒绝登录', async () => {
    const { post, sessionStore, close } = await build()
    const origSet = sessionStore.secondaryStorage.set
    let bumped = false
    const setSpy = vi
      .spyOn(sessionStore.secondaryStorage, 'set')
      .mockImplementation(async (key, value, ttl) => {
        await origSet(key, value, ttl)
        // 模拟登录刚写入 Redis 后、响应返回前，并发发生管理员全量强退 / 重置密码推进会话代次
        if (
          !bumped &&
          !key.startsWith('active-sessions-') &&
          !key.startsWith('revoked-sessions-before-')
        ) {
          bumped = true
          await Effect.runPromise(sessionStore.bumpUserEpoch(adminId))
        }
      })
    try {
      const res = await post('sign-in/username', admin)
      expect(res.statusCode).toBe(401)
      expect(bumped).toBe(true)
      const active = await Effect.runPromise(sessionStore.listUserSessions(adminId))
      expect(active).toHaveLength(0)
    } finally {
      setSpy.mockRestore()
      await close()
    }
  })
})
