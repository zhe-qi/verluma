import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import fastifyRateLimit from '@fastify/rate-limit'
import { Context, Deferred, Effect, Fiber, Layer } from 'effect'
import Fastify from 'fastify'
import { z } from 'zod'

import { cachedJson, invalidateCacheKeys, invalidateCachePrefix } from '#shared/cache'

import { stateRateStore } from '../http/state-rate-limit.ts'
import { postgresStateLayer, cleanExpiredState } from './postgres-state.ts'
import { RedisService } from './redis.layer.ts'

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
    it.live('两个实例同时命中空键或脏值时，迟到的回源不能覆盖先完成的结果', () =>
      Effect.gen(function* () {
        const a = yield* build()
        const b = yield* build()
        const key = 'cache:test:' + randomUUID()
        for (const dirty of [false, true]) {
          if (dirty) {
            yield* a.set(key, 'dirty')
          }
          const started = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const options = { ttlSeconds: 60 }
          const slow = yield* Effect.forkChild(
            a.getOrSetJson(
              key,
              z.string(),
              options,
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as('old'),
              ),
            ),
          )
          yield* Deferred.await(started)
          assert.strictEqual(
            yield* b.getOrSetJson(key, z.string(), options, Effect.succeed('new')),
            'new',
          )
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(slow), 'old')
          assert.strictEqual(yield* b.get(key), '"new"')
          yield* a.del(key)
        }
      }).pipe(Effect.scoped),
    )

    it.live('跨实例失效后，先开始的旧查询不能回填，也不能覆盖新的缓存', () =>
      Effect.gen(function* () {
        const a = yield* build()
        const b = yield* build()
        const prefix = `cache:test:${randomUUID()}:`
        const key = prefix + 'entry'
        const read = (state: RedisService['Service'], load: Effect.Effect<string | null>) =>
          cachedJson(key, z.string(), { ttlSeconds: 60 }, load).pipe(
            Effect.provideService(RedisService, state),
          )
        for (const byPrefix of [false, true]) {
          const started = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const old = yield* Effect.forkChild(
            read(
              a,
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(byPrefix ? null : 'old'),
              ),
            ),
          )
          yield* Deferred.await(started)
          yield* (byPrefix ? invalidateCachePrefix(prefix) : invalidateCacheKeys(key)).pipe(
            Effect.provideService(RedisService, b),
          )
          if (byPrefix) {
            yield* read(b, Effect.succeed('new'))
          }
          const joined = yield* Effect.forkChild(read(a, Effect.succeed('miss')), {
            startImmediately: true,
          })
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(old)
          const expected = byPrefix ? 'new' : 'miss'
          assert.strictEqual(yield* Fiber.join(joined), expected)
          assert.strictEqual(yield* read(b, Effect.succeed('unexpected')), expected)
          yield* b.del(key)
        }
      }).pipe(Effect.scoped),
    )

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
