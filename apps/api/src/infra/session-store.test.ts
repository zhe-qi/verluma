import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { isAPIError } from 'better-auth/api'
import { Cause, Clock, Context, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { instantToDate } from '@verluma/db/columns'

import { authRequestContext, type AuthRequestState } from './auth-hooks.ts'
import { AuthService } from './auth.layer.ts'
import { RedisService, redactRedisKeyForLog } from './redis.layer.ts'
import { SessionStoreService, makeSessionStore, type SessionOverlayEntry } from './session-store.ts'

const redisUrl = process.env['VERLUMA_TEST_REDIS_URL']

function enrollmentState(sessionOverlay: Map<string, SessionOverlayEntry>): AuthRequestState {
  return {
    context: Context.empty(),
    enrollment: { adapter: memoryAdapter({})({}), afterCommit: [], sessionOverlay },
  }
}

const sessionFixture = Effect.gen(function* () {
  const redis = yield* RedisService
  const store = makeSessionStore(redis, yield* Clock.Clock)
  const userId = randomUUID()
  const createdAt = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const expiresAt = createdAt.add({ seconds: 120 })
  const keys = [
    `active-sessions:${userId}`,
    `session-epoch:${userId}`,
    `revoked-sessions-before:${userId}`,
  ]
  const session = () => {
    const id = randomUUID()
    const token = randomUUID()
    keys.push(`session:${token}`, `session:id:${id}`)
    return { id, token, userId, createdAt, expiresAt }
  }
  yield* Effect.addFinalizer(() => redis.del(...keys).pipe(Effect.orDie))
  return { redis, store, session }
})

for (const backend of ['Stub', 'Redis'] as const) {
  describe.skipIf(backend === 'Redis' && !redisUrl)(`Better Auth 并发吊销（${backend}）`, () => {
    const redisLayer = backend === 'Redis' ? RedisService.layerLive(redisUrl!) : redisLayerStub()
    it.effect('创建标记不能用于其他会话，签发期间发生全量吊销时拒绝创建', () =>
      Effect.gen(function* () {
        const { redis, store, session: makeSession } = yield* sessionFixture
        const state = { context: Context.empty() }
        const session = makeSession()
        const { id, userId, token } = session
        const payload = JSON.stringify({ session, user: { id: userId } })
        const write = () =>
          Effect.tryPromise({
            try: async () =>
              authRequestContext.run(state, () => store.secondaryStorage.set(token, payload, 120)),
            catch: (error) => error,
          }).pipe(Effect.flip)
        store.markSessionCreation(state, { ...session, id: randomUUID() }, 0)
        const mismatch = yield* write()
        assert.isTrue(isAPIError(mismatch) && mismatch.statusCode === 401)
        store.markSessionCreation(state, session, 0)
        yield* store.revokeUserSessions(userId)
        const revoked = yield* write()
        assert.isTrue(isAPIError(revoked) && revoked.statusCode === 401)
        assert.deepEqual(yield* redis.mget(`session:${token}`, `session:id:${id}`), [null, null])
        assert.isNull(
          yield* Effect.promise(async () =>
            store.secondaryStorage.get(`active-sessions-${userId}`),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(redisLayer)),
    )

    it.live.each([
      { operation: 'updateSession', keepCurrent: false },
      { operation: 'updateSession', keepCurrent: true },
      { operation: 'refreshUserSessions', keepCurrent: false },
      { operation: 'refreshUserSessions', keepCurrent: true },
    ] as const)(
      '$operation 读后吊销，回写不能复活会话（保留当前设备 $keepCurrent）',
      ({ operation, keepCurrent }) =>
        Effect.gen(function* () {
          const { redis, store, session } = yield* sessionFixture
          const target = session()
          const { id, userId, token, createdAt: now, expiresAt } = target
          const keep = session()
          const user = {
            id: userId,
            name: '更新后',
            email: 'test@example.test',
            emailVerified: false,
            createdAt: instantToDate(now),
            updatedAt: instantToDate(now),
          }
          let revoked = false
          const auth = betterAuth({
            baseURL: 'https://auth.example.test',
            secret: randomUUID(),
            database: memoryAdapter({ user: [user] }),
            secondaryStorage: {
              ...store.secondaryStorage,
              // 在 SDK 已读出旧值、尚未写入时完成吊销，避免靠计时碰撞。
              async set(key, value, ttl) {
                if (key === token) {
                  if (keepCurrent) {
                    const ids = await Effect.runPromise(
                      store.revokeUserSessions(userId, { keepSessionId: keep.id }),
                    )
                    assert.deepEqual(ids, [id])
                  } else {
                    assert.isNotNull(await Effect.runPromise(store.revokeSessionById(id, userId)))
                  }
                  revoked = true
                }
                await store.secondaryStorage.set(key, value, ttl)
              },
            },
          })
          const { internalAdapter } = yield* Effect.promise(() => auth.$context)
          yield* store.seedSession(target)
          yield* store.seedSession(keep)
          if (operation === 'updateSession') {
            yield* Effect.promise(() =>
              internalAdapter.updateSession(token, {
                expiresAt: instantToDate(now.add({ hours: 168 })),
              }),
            )
          } else {
            yield* Effect.promise(() => internalAdapter.refreshUserSessions(user))
          }
          assert.isTrue(revoked)
          assert.deepEqual(yield* redis.mget(`session:${token}`, `session:id:${id}`), [null, null])
          const client = redis.rawClient
          if (client) {
            assert.isNull(
              yield* Effect.promise(() => client.zscore(`active-sessions:${userId}`, token)),
            )
          }
          const refs = yield* Effect.promise(async () =>
            store.secondaryStorage.get(`active-sessions-${userId}`),
          )
          assert.strictEqual(
            refs,
            JSON.stringify([{ token: keep.token, expiresAt: expiresAt.epochMilliseconds }]),
          )
          const kept = yield* store.findSessionById(keep.id)
          assert.strictEqual(kept?.session.token, keep.token)
          if (operation === 'refreshUserSessions') {
            assert.strictEqual(kept?.user.name, user.name)
          }
        }).pipe(Effect.scoped, Effect.provide(redisLayer)),
    )

    it.effect('更新拒绝错配的身份和缺失或错指的反向索引，不修改主键和活跃集合', () =>
      Effect.gen(function* () {
        const { redis, store, session } = yield* sessionFixture
        const target = session()
        const { id, userId, token, expiresAt } = target
        const key = `session:${token}`
        const index = `session:id:${id}`
        const otherId = session().id
        const otherUserId = randomUUID()
        yield* Effect.addFinalizer(() =>
          redis.del(`active-sessions:${otherUserId}`).pipe(Effect.orDie),
        )
        yield* store.seedSession(target)
        const original = yield* redis.get(key)
        const update = (change: Partial<typeof target>) => {
          const next = { ...target, expiresAt: expiresAt.add({ hours: 1 }), ...change }
          const value = JSON.stringify({ session: next, user: { id: next.userId } })
          return Effect.promise(async () => store.secondaryStorage.set(token, value, 3720))
        }
        yield* redis.set(`session:id:${otherId}`, token, 120)
        yield* update({ id: otherId })
        yield* update({ userId: otherUserId })
        yield* update({ token: randomUUID() })
        yield* redis.del(index)
        yield* update({})
        assert.isNull(yield* redis.get(index))
        yield* redis.set(index, 'another-token', 120)
        yield* update({})
        assert.strictEqual(yield* redis.get(index), 'another-token')
        assert.strictEqual(yield* redis.get(key), original)
        assert.isNull(
          yield* Effect.promise(async () =>
            store.secondaryStorage.get(`active-sessions-${otherUserId}`),
          ),
        )
        assert.strictEqual(
          yield* Effect.promise(async () =>
            store.secondaryStorage.get(`active-sessions-${userId}`),
          ),
          JSON.stringify([{ token, expiresAt: expiresAt.epochMilliseconds }]),
        )
      }).pipe(Effect.scoped, Effect.provide(redisLayer)),
    )
  })
}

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

        const state = { context: Context.empty() }
        const session = {
          id: sessionId,
          userId,
          token,
          expiresAt,
          createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs),
        }
        const payload = JSON.stringify({ session, user: { id: userId } })
        const write = () =>
          Effect.promise(async () =>
            authRequestContext.run(state, () =>
              sessionStore.secondaryStorage.set(token, payload, 5),
            ),
          )
        sessionStore.markSessionCreation(state, session, 0)
        yield* write()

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
      assert.strictEqual(
        reloaded.session.expiresAt.epochMilliseconds,
        renewedExpiry.epochMilliseconds,
      )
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

      assert.isNull(
        yield* Effect.promise(async () => sessionStore.secondaryStorage.get(sameMsToken)),
      )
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

  it.effect('2FA 叠加层只允许新会话创建一次，提交前已吊销的其他会话不能随用户刷新复活', () =>
    Effect.gen(function* () {
      const { store, session } = yield* sessionFixture
      const overlay = new Map<string, SessionOverlayEntry>()
      const state = enrollmentState(overlay)
      const current = session()
      const other = session()
      const next = session()
      yield* store.seedSession(current)
      yield* store.seedSession(other)
      const write = (s: typeof next) =>
        store.secondaryStorage.set(
          s.token,
          JSON.stringify({
            session: s,
            user: { id: s.userId, twoFactorEnabled: true },
          }),
          120,
        )
      yield* Effect.promise(() =>
        authRequestContext.run(state, async () => {
          await write(other)
          store.markSessionCreation(state, next, 0)
          await write(next)
          await store.secondaryStorage.delete(current.token)
          await write(current)
        }),
      )
      assert.isNull(yield* store.findSessionById(next.id))
      yield* store.revokeSessionById(other.id)
      yield* Effect.promise(() => store.flushOverlay(overlay))
      assert.deepEqual(
        (yield* store.listUserSessions(current.userId)).map((r) => r.session.id),
        [next.id],
      )
      assert.strictEqual((yield* store.findSessionById(next.id))?.session.token, next.token)
      yield* store.revokeSessionById(next.id)
      yield* Effect.promise(() => store.flushOverlay(overlay))
      assert.isNull(yield* store.findSessionByToken(next.token))
    }).pipe(Effect.provide(redisLayerStub())),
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

      store.markSessionCreation(enrollmentState(overlay), { id: newId, userId, token: newToken }, 0)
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
              BETTER_AUTH_SECRET: '0'.repeat(32),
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
          const renewed = expiresAt.add({ seconds: 120 })
          yield* Effect.promise(async () =>
            store.secondaryStorage.set(
              tokA,
              JSON.stringify({
                session: {
                  id: sessA,
                  userId,
                  token: tokA,
                  deviceBound: false,
                  expiresAt: renewed,
                  createdAt: Temporal.Instant.fromEpochMilliseconds(nowMs),
                },
                user: { id: userId },
              }),
              240,
            ),
          )
          const refreshed = yield* store.findSessionById(sessA)
          assert.isTrue(refreshed?.session.deviceBound)
          assert.strictEqual(
            refreshed.session.expiresAt.epochMilliseconds,
            renewed.epochMilliseconds,
          )
          const client = (yield* RedisService).rawClient!
          assert.isAbove(yield* Effect.promise(() => client.ttl(`dbsc:session:${sessA}`)), 120)
          assert.strictEqual(
            yield* Effect.promise(() => client.zscore(`active-sessions:${userId}`, tokA)),
            String(renewed.epochMilliseconds),
          )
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
