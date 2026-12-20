import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import fastifyRateLimit from '@fastify/rate-limit'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { isAPIError } from 'better-auth/api'
import { Clock, Context, Deferred, Effect, Fiber, Layer } from 'effect'
import Fastify from 'fastify'

import { stateRateStore } from '../http/state-rate-limit.ts'
import { authRequestContext } from './auth-hooks.ts'
import { postgresStateLayer, cleanExpiredState } from './postgres-state.ts'
import { RedisService } from './redis.layer.ts'
import { makeSessionStore, type SessionOverlayEntry } from './session-store.ts'

const pg = process.env.VERLUMA_TEST_POSTGRES_URL
const url = process.env.VERLUMA_TEST_REDIS_URL

for (const [backend, connection] of [
  ['postgres', pg],
  ['redis', url],
] as const) {
  describe.skipIf(!connection)(backend + ' 独立实例共享状态', () => {
    const build = () =>
      Layer.build(
        backend === 'postgres'
          ? postgresStateLayer(connection!)
          : RedisService.layerLive(connection!),
      ).pipe(Effect.map((context) => Context.get(context, RedisService)))
    it.live('并发计数、单次消费、过期读取与分作用域撤权', () =>
      Effect.gen(function* () {
        const a = yield* build()
        const b = yield* build()
        const id = randomUUID()
        assert.strictEqual(yield* a.ping, 'PONG')
        assert.strictEqual(a.rawClient === undefined, backend === 'postgres')
        const counts = yield* Effect.forEach(
          Array.from({ length: 32 }, (_, i) => i),
          (i) => (i % 2 ? a : b).incrWithExpire(id, 10),
          { concurrency: 16 },
        )
        assert.deepStrictEqual(
          counts.toSorted((x, y) => x - y),
          Array.from({ length: 32 }, (_, i) => i + 1),
        )
        const ticket = 'step-up:' + id
        yield* b.set(ticket, id, 30)
        const reads = yield* Effect.forEach(counts, (i) => (i % 2 ? a : b).getDel(ticket), {
          concurrency: 16,
        })
        assert.deepStrictEqual(reads.filter(Boolean), [id])
        assert.deepStrictEqual(yield* a.mget(ticket, id, ticket), [null, '32', null])
        const { key } = yield* a.getPrincipalCache(id, id)
        yield* a.set(key, 'snapshot', 60)
        assert.strictEqual((yield* b.getPrincipalCache(id, id)).raw, 'snapshot')
        yield* b.bumpAuthzVersion('other-' + id)
        assert.strictEqual((yield* a.getPrincipalCache(id, id)).raw, 'snapshot')
        yield* b.bumpUserAuthzVersion(id, id)
        assert.isNull((yield* a.getPrincipalCache(id, id)).raw)
        yield* a.set(id, 'expire', 1)
        yield* Effect.sleep(1100)
        assert.isNull(yield* b.get(id))
        assert.strictEqual(yield* b.incr(id), 1)
        yield* a.del(id, key, 'authz:uver:' + id + ':' + id, 'authz:ver:other-' + id)
      }).pipe(Effect.scoped),
    )
    it.live('Fastify 路由限流在两个进程实例间共享，窗口按路径隔离', () =>
      Effect.gen(function* () {
        const key = randomUUID()
        const open = Effect.gen(function* () {
          const state = yield* build()
          return yield* Effect.acquireRelease(
            Effect.promise(async () => {
              const app = Fastify()
              await app.register(fastifyRateLimit, {
                ...(state.postgres
                  ? { store: stateRateStore(state.postgres.rateLimit) }
                  : { redis: state.rawClient }),
                keyGenerator: () => key,
                max: 1,
                timeWindow: 60000,
                skipOnError: true,
              })
              for (const path of ['/first', '/second']) {
                app.get(path, { config: { rateLimit: { max: 2 } } }, async () => 'ok')
              }
              await app.ready()
              return { app }
            }),
            ({ app }) => Effect.promise(() => app.close()),
          )
        })
        const a = yield* open
        const b = yield* open
        const res = yield* Effect.promise(() =>
          Promise.all(
            [a, b, a, b, a, b].map(({ app }) => app.inject({ method: 'GET', url: '/first' })),
          ),
        )
        assert.deepStrictEqual(
          res.map((r) => r.statusCode).sort((x, y) => x - y),
          [200, 200, 429, 429, 429, 429],
        )
        const wait = Number(res.find((r) => r.statusCode === 429)?.headers['retry-after'])
        assert.isTrue(wait > 0 && wait <= 60)
        const other = yield* Effect.promise(() => b.app.inject({ method: 'GET', url: '/second' }))
        assert.strictEqual(other.statusCode, 200)
      }).pipe(Effect.scoped),
    )
    for (const revoked of [true, false]) {
      it.live(
        revoked
          ? '轮换提交前单独吊销原会话时拒绝签发新会话'
          : '轮换成功时新旧会话原子交接，原设备绑定不复用',
        () =>
          Effect.gen(function* () {
            const clock = yield* Clock.Clock
            const a = makeSessionStore(yield* build(), clock)
            const b = makeSessionStore(yield* build(), clock)
            const userId = randomUUID()
            const createdAt = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
            const current = {
              userId,
              id: randomUUID(),
              token: randomUUID(),
              createdAt,
              expiresAt: createdAt.add({ minutes: 5 }),
            }
            yield* a.seedSession(current)
            const next = { ...current, id: randomUUID(), token: randomUUID() }
            const sessionOverlay = new Map<string, SessionOverlayEntry>()
            const state = {
              context: Context.empty(),
              sessionId: current.id,
              sessionUserId: userId,
              enrollment: { adapter: memoryAdapter({})({}), afterCommit: [], sessionOverlay },
            }
            a.markSessionCreation(state, next, 0)
            yield* Effect.promise(() =>
              authRequestContext.run(state, async () => {
                await a.secondaryStorage.set(
                  next.token,
                  JSON.stringify({ session: next, user: { id: userId } }),
                  300,
                )
                await a.secondaryStorage.delete(current.token)
              }),
            )
            if (!revoked) {
              assert.isTrue(yield* b.bindDevice(current.id, 'test-device', 300))
              yield* Effect.promise(() => a.flushOverlay(sessionOverlay))
              assert.isNull(yield* b.findSessionById(current.id))
              assert.isNull(yield* b.getDeviceBinding(current.id))
              assert.isNull(yield* b.getDeviceBinding(next.id))
              assert.strictEqual((yield* b.findSessionById(next.id))?.session.token, next.token)
              assert.deepStrictEqual(yield* b.revokeUserSessions(userId), [next.id])
              return
            }
            yield* b.revokeSessionById(current.id, userId)
            const failed = yield* Effect.flip(
              Effect.tryPromise(() => a.flushOverlay(sessionOverlay)),
            )
            assert.ok(isAPIError(failed.cause))
            assert.strictEqual(failed.cause.status, 'UNAUTHORIZED')
            assert.isNull(yield* b.findSessionById(next.id))
          }).pipe(Effect.scoped),
      )
    }
    it.live('跨实例轮换、DBSC 首次绑定和时间片、吊销后拒绝旧快照刷新', () =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock
        const a = makeSessionStore(yield* build(), clock)
        const b = makeSessionStore(yield* build(), clock)
        const userId = randomUUID()
        const createdAt = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
        const session = () => ({
          userId,
          id: randomUUID(),
          token: randomUUID(),
          createdAt,
          expiresAt: createdAt.add({ minutes: 5 }),
        })
        const one = session(),
          two = session()
        yield* a.seedSession(one)
        yield* b.seedSession(two)
        assert.lengthOf(yield* a.listUserSessions(userId), 2)
        const bound = yield* Effect.all(
          [a.bindDevice(one.id, 'a', 60), b.bindDevice(one.id, 'b', 60)],
          { concurrency: 2 },
        )
        assert.lengthOf(bound.filter(Boolean), 1)
        const slots = yield* Effect.all(
          [a.advanceDeviceRefreshSlot(one.id, 1), b.advanceDeviceRefreshSlot(one.id, 1)],
          { concurrency: 2 },
        )
        assert.lengthOf(slots.filter(Boolean), 1)
        const value = JSON.stringify({ session: one, user: { id: userId } })
        yield* Effect.promise(async () => b.secondaryStorage.set(one.token, value, 300))
        assert.isTrue((yield* a.findSessionById(one.id))?.session.deviceBound)
        assert.strictEqual((yield* b.getDeviceBinding(one.id))?.refreshSlot, 1)
        assert.deepStrictEqual(yield* a.revokeUserSessions(userId, { keepSessionId: two.id }), [
          one.id,
        ])
        yield* Effect.promise(async () => b.secondaryStorage.set(one.token, value, 300))
        assert.isNull(yield* a.findSessionByToken(one.token))
        assert.isNull(yield* a.getDeviceBinding(one.id))
        assert.lengthOf(yield* b.listUserSessions(userId), 1)
        assert.deepStrictEqual(yield* b.revokeUserSessions(userId), [two.id])
        assert.strictEqual(yield* a.getUserEpoch(userId), 2)
        assert.isFalse(yield* a.hasActiveSession(two.id, userId))
      }).pipe(Effect.scoped),
    )
    it.live(
      '订阅后收取唯一跨实例消息，临界区独占并在中断后释放',
      () =>
        Effect.gen(function* () {
          const a = yield* build(),
            b = yield* build()
          const key = randomUUID()
          const ready = yield* Deferred.make<void>()
          const received = yield* Deferred.make<void>()
          const messages: string[] = []
          yield* a.subscribeScoped(
            key,
            (msg) => {
              messages.push(msg)
              Effect.runSync(Deferred.succeed(received, undefined))
            },
            () => {
              Effect.runSync(Deferred.succeed(ready, undefined))
            },
          )
          yield* Deferred.await(ready)
          yield* b.publish(key, key)
          yield* Deferred.await(received)
          const entered = yield* Deferred.make<void>()
          const options = { ttlMs: 1000, renewIntervalMs: 250 }
          const holder = yield* Effect.forkScoped(
            a.withLock(
              key,
              options,
              Effect.andThen(Deferred.succeed(entered, undefined), Effect.never),
            ),
          )
          yield* Deferred.await(entered)
          yield* Effect.sleep(1250)
          assert.strictEqual(
            (yield* Effect.flip(b.withLock(key, options, Effect.void))).code,
            'CONFLICT',
          )
          yield* Fiber.interrupt(holder)
          assert.strictEqual(
            yield* b.withLock(key, { ...options, retryAttempts: 5 }, Effect.succeed('ok')),
            'ok',
          )
          assert.deepStrictEqual(messages, [key])
        }).pipe(Effect.scoped),
      15000,
    )
  })
}

it.live.skipIf(!pg)(
  'PostgreSQL 安全窗口、租约失效、回滚、过期回收与缓存隔离',
  () =>
    Effect.gen(function* () {
      const service = yield* RedisService
      const state = service.postgres!
      const { sql } = state
      const key = randomUUID()
      const result = yield* Effect.forEach(
        Array.from({ length: 12 }),
        () => state.loginFailure(key, 'lock:' + key, 60, 5),
        { concurrency: 12 },
      )
      assert.strictEqual(Math.max(...result), 12)
      assert.strictEqual(yield* service.get('lock:' + key), '12')
      const counts = yield* Effect.promise(() =>
        Promise.all(Array.from({ length: 12 }, () => state.rateLimit(key, 5000, 'incr'))),
      )
      assert.strictEqual(Math.max(...counts.map((row) => row.current)), 12)
      assert.isTrue(counts.every((r) => r.ttl > 0 && r.ttl <= 5000))
      const cache = 'cache:' + key
      yield* service.set(cache, key, 60)
      yield* service.set('captcha:' + key, key, 60)
      assert.lengthOf((yield* service.scanKeys({ prefix: 'captcha:' })).items, 0)
      assert.strictEqual((yield* service.unlinkByPrefix(cache)).deletedCount, 1)
      assert.strictEqual(yield* service.get('captcha:' + key), key)
      yield* Effect.promise(() =>
        sql
          .begin(async (tx) => {
            await state.increment(tx, key)
            throw new Error('测试回滚')
          })
          .then(
            () => assert.fail('未回滚'),
            (error) => assert.strictEqual((error as Error).message, '测试回滚'),
          ),
      )
      assert.strictEqual(yield* service.get(key), '12')
      const owner = randomUUID()
      const lost = yield* Effect.flip(
        service.withLock(
          key,
          { ttlMs: 1500, renewIntervalMs: 100 },
          Effect.gen(function* () {
            yield* Effect.promise(
              () => sql`update state_leases set owner=${owner} where resource=${key}`,
            )
            yield* Effect.never
          }),
        ),
      )
      assert.strictEqual(lost.code, 'CONFLICT')
      const rows = yield* Effect.promise(
        () => sql`select owner from state_leases where resource=${key}`,
      )
      assert.strictEqual(rows[0]?.owner, owner)
      yield* Effect.promise(
        () => sql`update state_entries set expires_at=clock_timestamp() where key=${key}`,
      )
      assert.isNull(yield* service.get(key))
      yield* cleanExpiredState(sql)
      assert.lengthOf(
        yield* Effect.promise(() => sql`select key from state_entries where key=${key}`),
        0,
      )
    }).pipe(Effect.provide(postgresStateLayer(pg!))),
  15000,
)
