import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, describe, expect, it } from '@effect/vitest'
import { Context, Effect, Layer } from 'effect'

import { appError } from '#shared/errors'

import { makeAuthRateLimitStorage } from './auth-rate-limit.ts'
import { AuthService } from './auth.layer.ts'
import { DbService } from './db.layer.ts'
import { postgresStateLayer } from './postgres-state.ts'
import { RedisService } from './redis.layer.ts'

describe('Better Auth 跨实例限流', () => {
  const production = {
    NODE_ENV: 'production',
    APP_PUBLIC_URL: 'https://api.example.test',
    ADMIN_ORIGIN: 'https://admin.example.test',
    BETTER_AUTH_SECRET: randomUUID(),
    BETTER_AUTH_URL: 'https://api.example.test',
  } as const

  it('共享存储失败时拒绝请求，不使用本地计数放行', async () => {
    const storage = makeAuthRateLimitStorage({
      incrWithExpire: () => Effect.fail(appError('INTERNAL_SERVER_ERROR')),
    })
    await expect(storage.consume('test', { window: 10, max: 5 })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    })
  })

  it('无效计数不能被视为尚有余额', async () => {
    const storage = makeAuthRateLimitStorage({ incrWithExpire: () => Effect.succeed(0) })
    await expect(storage.consume('test', { window: 10, max: 5 })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    })
  })

  const pg = process.env.VERLUMA_TEST_POSTGRES_URL
  it.live.skipIf(!pg)('生产认证入口在计数故障时返回 503', () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(postgresStateLayer(pg!))
      const state = Context.get(context, RedisService)
      const layer = AuthService.layerLive(production).pipe(
        Layer.provide([
          DbService.layerPostgres(pg!),
          Layer.succeed(RedisService, {
            ...state,
            incrWithExpire: () => Effect.fail(appError('INTERNAL_SERVER_ERROR')),
          }),
        ]),
      )
      const auth = Context.get(yield* Layer.build(layer), AuthService)
      const response = yield* Effect.promise(() =>
        auth.handler(
          new Request('https://api.example.test/api/auth/ok', {
            headers: { 'x-verluma-client-ip': '192.0.2.1' },
          }),
        ),
      )
      assert.equal(response.status, 503)
      assert.isFalse(response.headers.has('set-cookie'))
      assert.isFalse(response.headers.has('set-auth-token'))
    }).pipe(Effect.scoped),
  )

  for (const [backend, url] of [
    ['postgres', process.env.VERLUMA_TEST_POSTGRES_URL],
    ['redis', process.env.VERLUMA_AUTH_TEST_REDIS_URL],
  ] as const) {
    it.live.skipIf(!pg || !url)(`${backend} 生产登录入口在两个实例间共享同一个限流窗口`, () =>
      Effect.gen(function* () {
        const build = () =>
          Layer.build(
            AuthService.layerLive(production).pipe(
              Layer.provide([
                DbService.layerPostgres(pg!),
                backend === 'postgres' ? postgresStateLayer(url!) : RedisService.layerLive(url!),
              ]),
            ),
          ).pipe(Effect.map((context) => Context.get(context, AuthService)))
        const a = yield* build()
        const b = yield* build()
        // 使用独立文档地址和空表单，只检查 SDK 的登录限流，不涉及任何账号。
        const ip = '2001:db8::' + randomUUID().slice(0, 4) + ':' + randomUUID().slice(0, 4)
        const statuses: number[] = []
        for (const auth of [a, b, a, b]) {
          const response = yield* Effect.promise(() =>
            auth.handler(
              new Request(production.BETTER_AUTH_URL + '/api/auth/sign-in/username', {
                method: 'POST',
                headers: {
                  origin: production.ADMIN_ORIGIN,
                  'content-type': 'application/json',
                  'x-verluma-client-ip': ip,
                },
                body: '{}',
              }),
            ),
          )
          statuses.push(response.status)
          assert.isFalse(response.headers.has('set-cookie'))
        }
        assert.deepEqual(statuses, [400, 400, 400, 429])
      }).pipe(Effect.scoped),
    )

    it.live.skipIf(!url)(`${backend} 两个实例共用额度，并发只允许前三次，到期重新计数`, () =>
      Effect.gen(function* () {
        const build = () =>
          Layer.build(
            backend === 'postgres' ? postgresStateLayer(url!) : RedisService.layerLive(url!),
          ).pipe(
            Effect.map((context) => makeAuthRateLimitStorage(Context.get(context, RedisService))),
          )
        const a = yield* build()
        const b = yield* build()
        const key = randomUUID()
        const rule = { window: 1, max: 3 }
        const results = yield* Effect.promise(() =>
          Promise.all(Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).consume(key, rule))),
        )
        assert.lengthOf(
          results.filter((result) => result.allowed),
          3,
        )
        assert.lengthOf(
          results.filter((result) => !result.allowed && result.retryAfter === 1),
          13,
        )
        yield* Effect.sleep(1100)
        assert.deepStrictEqual(yield* Effect.promise(() => a.consume(key, rule)), {
          allowed: true,
          retryAfter: null,
        })
      }).pipe(Effect.scoped),
    )
  }
})
