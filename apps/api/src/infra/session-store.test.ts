import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'

import { AuthService } from './auth.layer.ts'
import { RedisService, redactRedisKeyForLog } from './redis.layer.ts'
import { SessionStoreService, makeSessionStore, type SessionOverlayEntry } from './session-store.ts'

const redisUrl = process.env['VERLUMA_TEST_REDIS_URL']

describe('SessionStoreService 安全边界、原子性与时钟一致性', () => {
  it.effect('secondaryStorage 绝不透传含冒号键名，隔离限流键并跳过 verification:* 镜像', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const sessionStore = yield* SessionStoreService
      const sessionId = randomUUID()
      const userId = randomUUID()
      const token = 'tok-oracle-check'
      const nowMs = yield* Clock.currentTimeMillis
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000)

      yield* sessionStore.seedSession({ id: sessionId, userId, token, expiresAt })
      assert.isTrue(yield* sessionStore.bindDevice(sessionId, '{"kty":"EC"}', 3_600))

      // 未认证 Bearer 传入 dbsc:session:<id> 时必须强制映射为 session:dbsc:session:<id>，不得命中 DBSC 键
      const oracleRead = yield* Effect.promise(async () =>
        sessionStore.secondaryStorage.get(`dbsc:session:${sessionId}`),
      )
      assert.isNull(oracleRead)

      // verification:* 由 PG 权威维护，secondaryStorage 直接跳过读写
      yield* Effect.promise(async () =>
        sessionStore.secondaryStorage.set('verification:2fa-test', '{"value":"u1"}', 300),
      )
      assert.isNull(
        yield* Effect.promise(async () =>
          sessionStore.secondaryStorage.get('verification:2fa-test'),
        ),
      )
      assert.isNull(yield* redis.get('verification:2fa-test'))

      // IPv4 与 IPv6 限流键统一落入 ratelimit:auth: 命名空间
      const v4Count = yield* Effect.promise(async () =>
        sessionStore.secondaryStorage.increment!('127.0.0.1|/sign-in/username', 60),
      )
      const v6Count = yield* Effect.promise(async () =>
        sessionStore.secondaryStorage.increment!('::1|/sign-in/username', 60),
      )
      assert.strictEqual(v4Count, 1)
      assert.strictEqual(v6Count, 1)
      assert.strictEqual(yield* redis.get('ratelimit:auth:127.0.0.1|/sign-in/username'), '1')
      assert.strictEqual(yield* redis.get('ratelimit:auth:::1|/sign-in/username'), '1')
    }).pipe(
      Effect.provide(
        (() => {
          const redisLayer = redisLayerStub()
          return Layer.mergeAll(
            redisLayer,
            SessionStoreService.layer.pipe(Layer.provide(redisLayer)),
          )
        })(),
      ),
    ),
  )

  it.effect(
    '自定义 Clock 与 redisLayerStub 在 secondaryStorage 和 SessionStore 间保持 TTL 一致',
    () =>
      Effect.gen(function* () {
        const sessionStore = yield* SessionStoreService
        const sessionId = randomUUID()
        const userId = randomUUID()
        const token = 'tok-clock-sync'
        const nowMs = yield* Clock.currentTimeMillis
        const expiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 5_000)

        yield* Effect.promise(async () =>
          sessionStore.secondaryStorage.set(
            token,
            JSON.stringify({
              session: {
                id: sessionId,
                userId,
                token,
                expiresAt: expiresAt.toString(),
                createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
                updatedAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
              },
              user: { id: userId, name: '时钟用户', email: 'clock@verluma.dev' },
            }),
            5,
          ),
        )

        assert.isNotNull(
          yield* Effect.promise(async () => sessionStore.secondaryStorage.get(token)),
        )
        assert.isNotNull(yield* sessionStore.findSessionByToken(token))

        yield* TestClock.adjust('6 seconds')
        assert.isNull(yield* Effect.promise(async () => sessionStore.secondaryStorage.get(token)))
        assert.isNull(yield* sessionStore.findSessionByToken(token))
      }).pipe(
        Effect.provide(
          (() => {
            const redisLayer = redisLayerStub()
            return Layer.mergeAll(
              redisLayer,
              SessionStoreService.layer.pipe(Layer.provide(redisLayer)),
            )
          })(),
        ),
      ),
  )

  it.effect('DBSC 绑定不会复活已吊销会话，且滑动续期不会将已绑定会话降级为未绑定', () =>
    Effect.gen(function* () {
      const sessionStore = yield* SessionStoreService
      const nowMs = yield* Clock.currentTimeMillis
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000)
      const userId = randomUUID()

      // 1. 已吊销会话拒绝绑定，且不得复活 session:{token}
      const revokedId = randomUUID()
      const revokedToken = 'tok-revoked-no-resurrect'
      yield* sessionStore.seedSession({ id: revokedId, userId, token: revokedToken, expiresAt })
      yield* sessionStore.revokeSessionById(revokedId, userId)
      assert.isFalse(yield* sessionStore.bindDevice(revokedId, '{"kty":"EC"}', 3_600))
      assert.isNull(yield* sessionStore.findSessionByToken(revokedToken))
      assert.isNull(yield* sessionStore.getDeviceBinding(revokedId))

      // 2. 已绑定会话在滑动续期写回 deviceBound: false 时仍强制保留 deviceBound: true
      const boundId = randomUUID()
      const boundToken = 'tok-bound-sliding'
      yield* sessionStore.seedSession({ id: boundId, userId, token: boundToken, expiresAt })
      assert.isTrue(yield* sessionStore.bindDevice(boundId, '{"kty":"EC"}', 3_600))

      const renewedExpiry = Temporal.Instant.fromEpochMilliseconds(nowMs + 7_200_000)
      yield* Effect.promise(async () =>
        sessionStore.secondaryStorage.set(
          boundToken,
          JSON.stringify({
            session: {
              id: boundId,
              userId,
              token: boundToken,
              deviceBound: false,
              expiresAt: renewedExpiry.toString(),
              createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
              updatedAt: Temporal.Instant.fromEpochMilliseconds(nowMs + 1000).toString(),
            },
            user: { id: userId },
          }),
          7_200,
        ),
      )
      const reloaded = yield* sessionStore.findSessionByToken(boundToken)
      assert.isTrue(reloaded?.session.deviceBound)
    }).pipe(
      Effect.provide(
        (() => {
          const redisLayer = redisLayerStub()
          return Layer.mergeAll(
            redisLayer,
            SessionStoreService.layer.pipe(Layer.provide(redisLayer)),
          )
        })(),
      ),
    ),
  )

  it.effect('全量吊销水位线推进到 now+1，同一毫秒内签发的会话不再存活', () =>
    Effect.gen(function* () {
      const sessionStore = yield* SessionStoreService
      const userId = randomUUID()
      const nowMs = yield* Clock.currentTimeMillis
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000)

      yield* sessionStore.revokeUserSessions(userId)

      const sameMsToken = 'tok-watermark-same-ms'
      const laterToken = 'tok-watermark-later'
      yield* sessionStore.seedSession({
        id: randomUUID(),
        userId,
        token: sameMsToken,
        expiresAt,
        createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs),
      })
      yield* sessionStore.seedSession({
        id: randomUUID(),
        userId,
        token: laterToken,
        expiresAt,
        createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs + 1),
      })

      assert.isNull(yield* sessionStore.findSessionByToken(sameMsToken))
      assert.isNotNull(yield* sessionStore.findSessionByToken(laterToken))
    }).pipe(
      Effect.provide(
        (() => {
          const redisLayer = redisLayerStub()
          return Layer.mergeAll(
            redisLayer,
            SessionStoreService.layer.pipe(Layer.provide(redisLayer)),
          )
        })(),
      ),
    ),
  )

  it.effect('flushOverlay 两阶段先写后删：写新会话失败时不提前删除旧会话', () =>
    Effect.gen(function* () {
      const baseRedis = yield* RedisService
      const clock = yield* Clock.Clock
      const nowMs = yield* Clock.currentTimeMillis
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000)
      const userId = randomUUID()
      const oldId = randomUUID()
      const newId = randomUUID()
      const oldToken = 'tok-overlay-old'
      const newToken = 'tok-overlay-new'

      const flakyRedis = {
        ...baseRedis,
        set: (key: string, value: string, ttlSeconds?: number) =>
          key === `session:${newToken}`
            ? Effect.fail({
                _tag: 'AppError' as const,
                code: 'INTERNAL_SERVER_ERROR' as const,
                status: 500,
                message: 'fail',
                why: 'injected-new-session-failure',
              } as never)
            : baseRedis.set(key, value, ttlSeconds),
      }
      const store = makeSessionStore(flakyRedis, clock)
      yield* store.seedSession({ id: oldId, userId, token: oldToken, expiresAt })

      // 模拟 JS Map 插入顺序：先 delete 旧键，再 set 新键
      const overlay = new Map<string, SessionOverlayEntry>([
        [`session:${oldToken}`, { kind: 'delete' }],
        [
          `session:${newToken}`,
          {
            kind: 'set',
            ttl: 3600,
            value: JSON.stringify({
              session: {
                id: newId,
                userId,
                token: newToken,
                expiresAt: expiresAt.toString(),
                createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
                updatedAt: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
              },
              user: { id: userId },
            }),
          },
        ],
      ])

      const exit = yield* Effect.exit(
        Effect.tryPromise({
          try: () => store.flushOverlay(overlay),
          catch: (e) => e,
        }),
      )
      assert.isTrue(Exit.isFailure(exit))
      // 新会话写入失败时旧会话仍保持完好，不出现双空踢下线
      assert.isNotNull(yield* store.findSessionByToken(oldToken))
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it('敏感 Redis 键脱敏函数与生产环境缺 Redis 启动门禁', async () => {
    assert.strictEqual(redactRedisKeyForLog('session:secret-token-xyz'), 'session:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('verification:2fa-secret'), 'verification:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('captcha:challenge-123'), 'captcha:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('dbsc:session:uuid-1'), 'dbsc:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('authz:ver'), 'authz:ver')

    const harness = await createPgliteTestHarness()
    try {
      const exit = await Effect.runPromiseExit(
        AuthService.pipe(
          Effect.provide(
            AuthService.layerLive({
              NODE_ENV: 'production',
              APP_PUBLIC_URL: 'https://api.example.test',
              ADMIN_ORIGIN: 'https://admin.example.test',
              BETTER_AUTH_URL: 'https://api.example.test',
              BETTER_AUTH_SECRET: 'prod-secret-at-least-32-characters-long',
            }).pipe(Layer.provide(harness.dbLayer)),
          ),
        ),
      )
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause) as { readonly why?: string }
        assert.include(failure.why ?? '', 'RedisService')
      }
    } finally {
      await harness.close()
    }
  })
})

describe.skipIf(!redisUrl)('SessionStoreService 真实 Redis Lua 原子路径', () => {
  it.effect('真实 Redis 下验证 ZSET 并发索引、DBSC 原子绑定与滑动续期不降级', () =>
    Effect.gen(function* () {
      const store = yield* SessionStoreService
      const userId = randomUUID()
      const sessA = randomUUID()
      const sessB = randomUUID()
      const tokA = `tok-real-${sessA}`
      const tokB = `tok-real-${sessB}`
      const nowMs = yield* Clock.currentTimeMillis
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(nowMs + 120_000)

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.all(
            [
              store.seedSession({ id: sessA, userId, token: tokA, expiresAt }),
              store.seedSession({ id: sessB, userId, token: tokB, expiresAt }),
            ],
            { concurrency: 2 },
          )
          const listed = yield* store.listUserSessions(userId)
          assert.deepEqual(listed.map((r) => r.session.id).sort(), [sessA, sessB].sort())

          assert.isTrue(yield* store.bindDevice(sessA, '{"kty":"EC","x":"1"}', 120))
          assert.isFalse(yield* store.bindDevice(sessA, '{"kty":"EC","x":"2"}', 120))
          assert.deepEqual(yield* store.getDeviceBinding(sessA), {
            publicKey: '{"kty":"EC","x":"1"}',
            refreshSlot: 0,
          })
          assert.isTrue(yield* store.advanceDeviceRefreshSlot(sessA, 1))
          assert.isFalse(yield* store.advanceDeviceRefreshSlot(sessA, 1))

          const revoked = yield* store.revokeUserSessions(userId, { keepSessionId: sessA })
          assert.deepEqual(revoked, [sessB])
          assert.isNotNull(yield* store.findSessionById(sessA))
          assert.isNull(yield* store.findSessionById(sessB))
        }),
        store.revokeUserSessions(userId).pipe(Effect.ignore),
      )
    }).pipe(
      Effect.provide(
        (() => {
          const redisLayer = RedisService.layerLive(redisUrl!)
          return Layer.mergeAll(
            redisLayer,
            SessionStoreService.layerLive.pipe(Layer.provide(redisLayer)),
          )
        })(),
      ),
    ),
  )
})
