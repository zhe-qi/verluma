import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { Cause, Clock, Context, Effect, Exit, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll } from 'vitest'

import { currentInstant } from '#shared/current-instant'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { whileWriterHoldsLock } from '#testing/postgres-lock'
import { instantToDate } from '@verluma/db/columns'
import { sessions, users, verifications } from '@verluma/db/schema'

import { AuthService } from './auth.layer.ts'
import { DbService } from './db.layer.ts'
import { redactRedisKeyForLog } from './redis.layer.ts'
import { SessionStoreService, makeSessionStore } from './session-store.ts'

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

const fixture = Effect.gen(function* () {
  const db = yield* DbService
  const store = yield* SessionStoreService
  const userId = randomUUID()
  const createdAt = yield* currentInstant
  const expiresAt = createdAt.add({ minutes: 5 })
  yield* Effect.acquireRelease(
    db.use((d) => d.insert(users).values({ id: userId, name: '会话测试', username: userId })),
    () => db.use((d) => d.delete(users).where(eq(users.id, userId))).pipe(Effect.orDie),
  )
  const session = () => ({ id: randomUUID(), token: randomUUID(), userId, createdAt, expiresAt })
  return { db, store, userId, session }
})

describe('SessionStoreService 标准数据库会话', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(() => harness.close())
  const layer = () => SessionStoreService.layer.pipe(Layer.provideMerge(harness.dbLayer))

  it.effect('直接读取标准会话行，按用户和会话 ID 吊销，不将令牌和设备密钥带入列表或审计', () =>
    Effect.gen(function* () {
      const { db, store, userId, session } = yield* fixture
      const input = session()
      yield* db.use((d) =>
        d.insert(sessions).values({
          id: input.id,
          userId,
          token: input.token,
          expiresAt: instantToDate(input.expiresAt),
          createdAt: instantToDate(input.createdAt),
          updatedAt: instantToDate(input.createdAt),
          ipAddress: '   ',
          userAgent: 'x'.repeat(600),
        }),
      )
      assert.isTrue(yield* store.bindDevice(input.id, 'test-key'))
      assert.isFalse(yield* store.bindDevice(input.id, 'other-key'))
      const [bound] = yield* db.use((d) =>
        d.select({ updatedAt: sessions.updatedAt }).from(sessions).where(eq(sessions.id, input.id)),
      )
      const expected = {
        session: {
          id: input.id,
          userId,
          deviceBound: true,
          createdAt: input.createdAt,
          updatedAt: bound!.updatedAt.toTemporalInstant(),
          expiresAt: input.expiresAt,
          ipAddress: null,
          userAgent: 'x'.repeat(512),
        },
      }
      assert.deepEqual(yield* store.listUserSessions(userId), [expected])
      assert.deepEqual(yield* store.findSessionByToken(input.token), expected)
      assert.isNull(yield* store.findSessionByToken('dbsc:session:' + input.id))
      assert.isFalse(yield* store.hasActiveSession(input.id, randomUUID()))
      assert.isNull(yield* store.revokeSessionById(input.id, randomUUID()))
      assert.deepEqual(yield* store.revokeSessionById(input.id, userId), expected)
      assert.isNull(yield* store.findSessionById(input.id))
      assert.isNull(yield* store.getDeviceBinding(input.id))
      assert.isFalse(yield* store.bindDevice(input.id, 'test'))
      assert.isFalse(yield* store.advanceDeviceRefreshSlot(input.id, 1))
      assert.strictEqual(yield* store.getUserEpoch(userId), 0)
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )

  it.effect('登录令牌唯一，用户物理删除时关联会话与设备绑定一并删除', () =>
    Effect.gen(function* () {
      const { db, userId, store, session } = yield* fixture
      const input = session()
      yield* store.seedSession(input)
      assert.isTrue(yield* store.bindDevice(input.id, 'key'))
      const duplicate = yield* Effect.flip(store.seedSession({ ...input, id: randomUUID() }))
      assert.strictEqual(duplicate.code, 'UNIQUE_VIOLATION')
      assert.notInclude(JSON.stringify(duplicate), input.token)
      yield* db.use((d) => d.delete(users).where(eq(users.id, userId)))
      assert.isNull(yield* store.findSessionById(input.id))
      assert.isNull(yield* store.getDeviceBinding(input.id))
      assert.strictEqual((yield* Effect.flip(store.seedSession(input))).code, 'DEPENDENCY_IN_USE')
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )

  it.effect('设备后台刷新和普通续期改写更新时间，不能延长无活动记录的旧会话', () =>
    Effect.gen(function* () {
      const { db, store, userId, session } = yield* fixture
      const input = session()
      yield* store.seedSession({ ...input, expiresAt: input.createdAt.add({ hours: 1 }) })
      assert.isTrue(yield* store.bindDevice(input.id, 'key'))
      yield* TestClock.adjust('14 minutes')
      assert.isTrue(yield* store.advanceDeviceRefreshSlot(input.id, 1))
      yield* db.use((d) =>
        d
          .update(sessions)
          .set({ expiresAt: instantToDate(input.createdAt.add({ hours: 2 })) })
          .where(eq(sessions.id, input.id)),
      )
      yield* TestClock.adjust('1 minute')
      assert.isFalse(yield* store.hasActiveSession(input.id, userId, { lock: true }))
      assert.isNull(yield* store.recordActivity(input.id, userId, true))
      assert.isFalse(yield* store.advanceDeviceRefreshSlot(input.id, 2))
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )

  it.effect('到期边界即拒绝读取、绑定和刷新，不依赖后台删除', () =>
    Effect.gen(function* () {
      const { db, store, userId, session } = yield* fixture
      const bound = session()
      const plain = session()
      yield* store.seedSession(bound)
      yield* store.seedSession(plain)
      assert.isTrue(yield* store.hasActiveSession(bound.id, userId, { lock: true }))
      assert.isTrue(yield* store.bindDevice(bound.id, 'key'))
      assert.isTrue(yield* store.advanceDeviceRefreshSlot(bound.id, 3))
      assert.isFalse(yield* store.advanceDeviceRefreshSlot(bound.id, 2))
      yield* TestClock.adjust('5 minutes')
      assert.lengthOf(yield* store.listUserSessions(userId), 0)
      assert.isNull(yield* store.findSessionById(bound.id))
      assert.isNull(yield* store.findSessionByToken(bound.token))
      assert.isFalse(yield* store.hasActiveSession(bound.id, userId))
      assert.isFalse(yield* store.hasActiveSession(bound.id, userId, { lock: true }))
      assert.isNull(yield* store.recordActivity(bound.id, userId, true))
      assert.isNull(yield* store.recordActivity(plain.id, userId, false))
      assert.isFalse(yield* store.bindDevice(plain.id, 'key'))
      assert.isNull(yield* store.getDeviceBinding(bound.id))
      assert.isFalse(yield* store.advanceDeviceRefreshSlot(bound.id, 4))
      assert.isNull(yield* store.revokeSessionById(bound.id, userId))
      assert.deepEqual(yield* store.revokeUserSessions(userId), [])
      assert.lengthOf(yield* db.use((d) => d.select({ id: sessions.id }).from(sessions)), 2)
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )

  it.effect('禁用或软删除的用户不能通过会话复核、绑定设备或更新刷新序号', () =>
    Effect.gen(function* () {
      const { db, userId, store, session } = yield* fixture
      const bound = session()
      const plain = session()
      yield* store.seedSession(bound)
      yield* store.seedSession(plain)
      assert.isTrue(yield* store.bindDevice(bound.id, 'test'))
      const deletedAt = instantToDate(yield* currentInstant)
      for (const change of [{ status: 'disabled' }, { status: 'active', deletedAt }] as const) {
        yield* db.use((d) => d.update(users).set(change).where(eq(users.id, userId)))
        assert.isFalse(yield* store.hasActiveSession(bound.id, userId))
        assert.isFalse(yield* store.bindDevice(plain.id, 'key'))
        assert.isNull(yield* store.getDeviceBinding(bound.id))
        assert.isFalse(yield* store.advanceDeviceRefreshSlot(bound.id, 1))
      }
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )

  it.effect('批量撤销、代次、两步验证挑战及关联记录一起回滚或提交', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { db, userId, store, session } = yield* fixture
          const other = yield* fixture
          const a = session()
          const b = other.session()
          const keep = session()
          yield* store.seedSession(a)
          yield* store.seedSession(b)
          yield* store.seedSession(keep)
          const expiresAt = instantToDate(a.expiresAt)
          yield* db.use((d) =>
            d.insert(verifications).values([
              { identifier: '2fa-test', value: userId, expiresAt },
              { identifier: '2fa-attempts-2fa-test', value: '1', expiresAt },
              { identifier: '2fa-otp-2fa-test', value: 'test', expiresAt },
              { identifier: 'other', value: userId, expiresAt },
              { identifier: '2fa-foreign', value: other.userId, expiresAt },
            ]),
          )
          const challenges = db.use((d) =>
            d.select({ identifier: verifications.identifier }).from(verifications),
          )
          const revoke = store.revokeUsersSessions([userId, other.userId, userId])
          const failure = yield* Effect.flip(
            db.withTransaction(
              Effect.gen(function* () {
                yield* revoke
                assert.strictEqual(yield* store.getUserEpoch(userId), 1)
                assert.isFalse(yield* store.hasActiveSession(a.id, userId))
                assert.isFalse(yield* store.hasActiveSession(b.id, other.userId))
                assert.deepEqual(yield* challenges, [{ identifier: 'other' }])
                return yield* Effect.fail('测试回滚')
              }),
            ),
          )
          assert.strictEqual(failure, '测试回滚')
          assert.lengthOf(yield* challenges, 5)
          assert.strictEqual(yield* store.getUserEpoch(userId), 0)
          assert.isTrue(yield* store.hasActiveSession(a.id, userId))
          assert.isTrue(yield* store.hasActiveSession(b.id, other.userId))
          assert.deepEqual(yield* store.revokeUserSessions(userId, { keepSessionId: keep.id }), [
            a.id,
          ])
          assert.isTrue(yield* store.hasActiveSession(keep.id, userId))
          assert.sameMembers(
            (yield* challenges).map((row) => row.identifier),
            ['other', '2fa-foreign'],
          )
          assert.strictEqual(yield* store.bumpUserEpoch(other.userId), 1)
          assert.deepEqual(yield* challenges, [{ identifier: 'other' }])
          assert.isTrue(yield* store.hasActiveSession(b.id, other.userId))
          yield* revoke
          assert.strictEqual(yield* store.getUserEpoch(userId), 2)
          assert.strictEqual(yield* store.getUserEpoch(other.userId), 2)
          assert.isFalse(yield* store.hasActiveSession(keep.id, userId))
          assert.isFalse(yield* store.hasActiveSession(b.id, other.userId))
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provide(layer())),
  )

  it('敏感 Redis 键继续脱敏，生产环境仅提供会话库时拒绝缺少共享限流的认证实例', async () => {
    assert.strictEqual(redactRedisKeyForLog('session:secret-token-xyz'), 'session:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('verification:2fa-secret'), 'verification:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('captcha:challenge-123'), 'captcha:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('dbsc:session:uuid-1'), 'dbsc:[REDACTED]')
    assert.strictEqual(redactRedisKeyForLog('authz:ver'), 'authz:ver')
    const exit = await Effect.runPromiseExit(
      AuthService.pipe(
        Effect.provide(
          AuthService.layerLive({
            NODE_ENV: 'production',
            APP_PUBLIC_URL: 'https://api.example.test',
            ADMIN_ORIGIN: 'https://admin.example.test',
            BETTER_AUTH_URL: 'https://api.example.test',
            BETTER_AUTH_SECRET: '0'.repeat(32),
          }).pipe(Layer.provide(layer())),
        ),
      ),
    )
    assert.isTrue(Exit.isFailure(exit))
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause) as { readonly why?: string }
      assert.include(failure.why ?? '', '限流')
    }
  })
})

describe.skipIf(!pgUrl)('PostgreSQL 真实会话并发', () => {
  const layer = () =>
    SessionStoreService.layerLive.pipe(Layer.provideMerge(DbService.layerPostgres(pgUrl!)))

  for (const [action, title] of [
    ['approve', '审批复核'],
    ['activity', '记录操作'],
    ['bind', '绑定设备'],
    ['refresh', '更新刷新序号'],
  ] as const) {
    it.live(`等待会话行锁期间到期，拒绝${title}`, () =>
      Effect.gen(function* () {
        const { db, userId, store, session } = yield* fixture
        const input = session()
        yield* store.seedSession(input)
        const bound = action === 'refresh'
        if (bound) {
          assert.isTrue(yield* store.bindDevice(input.id, 'test-key'))
        }
        const sameId = eq(sessions.id, input.id)
        yield* db.use((d) =>
          d
            .update(sessions)
            .set({ expiresAt: sql`clock_timestamp() + interval '1 second'` })
            .where(sameId),
        )
        // 只持锁不修改行，确认等待已经发生后再等到会话过期。
        const accepted = yield* whileWriterHoldsLock(
          db.use((d) => d.select({ id: sessions.id }).from(sessions).where(sameId).for('update')),
          {
            approve: store.hasActiveSession(input.id, userId, { lock: true }),
            activity: store.recordActivity(input.id, userId, false).pipe(Effect.map(Boolean)),
            bind: store.bindDevice(input.id, 'test-key'),
            refresh: store.advanceDeviceRefreshSlot(input.id, 1),
          }[action],
          db.executeRows(
            sql`SELECT pg_sleep_until(${sessions.expiresAt} + interval '20 milliseconds') FROM ${sessions} WHERE ${sameId}`,
          ),
        )
        assert.isFalse(accepted)
        const [row] = yield* db.use((d) =>
          d
            .select({ deviceBound: sessions.deviceBound, refreshSlot: sessions.refreshSlot })
            .from(sessions)
            .where(sameId),
        )
        assert.deepEqual(row, { deviceBound: bound, refreshSlot: 0 })
      }).pipe(Effect.scoped, Effect.provide(layer())),
    )
  }

  it.live('独立连接池共用设备状态，首次绑定、刷新序号和全端撤销均原子生效', () =>
    Effect.gen(function* () {
      const { userId, store: a, session } = yield* fixture
      const db = Context.get(yield* Layer.build(DbService.layerPostgres(pgUrl!)), DbService)
      const b = makeSessionStore(db, yield* Clock.Clock)
      const one = session()
      const two = session()
      yield* a.seedSession(one)
      yield* b.seedSession(two)
      assert.lengthOf(yield* a.listUserSessions(userId), 2)
      const bound = yield* Effect.all([a.bindDevice(one.id, 'a'), b.bindDevice(one.id, 'b')], {
        concurrency: 2,
      })
      assert.lengthOf(bound.filter(Boolean), 1)
      const slots = yield* Effect.all(
        [a.advanceDeviceRefreshSlot(one.id, 1), b.advanceDeviceRefreshSlot(one.id, 1)],
        { concurrency: 2 },
      )
      assert.lengthOf(slots.filter(Boolean), 1)
      assert.isTrue((yield* a.findSessionById(one.id))?.session.deviceBound)
      assert.strictEqual((yield* b.getDeviceBinding(one.id))?.refreshSlot, 1)
      assert.deepStrictEqual(yield* a.revokeUserSessions(userId, { keepSessionId: two.id }), [
        one.id,
      ])
      assert.isNull(yield* b.findSessionByToken(one.token))
      assert.isNull(yield* a.getDeviceBinding(one.id))
      assert.lengthOf(yield* b.listUserSessions(userId), 1)
      const revoked = yield* Effect.all(
        [a.revokeUserSessions(userId), b.revokeUserSessions(userId)],
        { concurrency: 2 },
      )
      assert.deepStrictEqual(revoked.flat(), [two.id])
      assert.strictEqual(yield* a.getUserEpoch(userId), 3)
      assert.isFalse(yield* b.hasActiveSession(two.id, userId))
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )

  it.live('审批锁与撤销按提交顺序生效，已撤销会话的并发设备更新失败', () =>
    Effect.gen(function* () {
      const { userId, store, session } = yield* fixture
      const one = session()
      const two = session()
      const three = session()
      yield* store.seedSession(one)
      yield* store.seedSession(two)
      yield* store.seedSession(three)
      assert.isTrue(yield* store.bindDevice(three.id, 'key'))
      const revoked = yield* whileWriterHoldsLock(
        store.hasActiveSession(one.id, userId, { lock: true }),
        store.revokeSessionById(one.id, userId),
      )
      assert.strictEqual(revoked?.session.id, one.id)
      assert.isFalse(
        yield* whileWriterHoldsLock(
          store.revokeSessionById(two.id, userId),
          store.hasActiveSession(two.id, userId, { lock: true }),
        ),
      )
      assert.isFalse(
        yield* whileWriterHoldsLock(
          store.revokeSessionById(three.id, userId),
          store.advanceDeviceRefreshSlot(three.id, 2),
        ),
      )
    }).pipe(Effect.scoped, Effect.provide(layer())),
  )
})
