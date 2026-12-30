import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { instantToDate } from '@verluma/db/columns'
import {
  idempotencyKeys,
  sessions,
  users,
  verifications,
  webhookEventDedups,
  webhookEvents,
} from '@verluma/db/schema'

import { createTasks } from './tasks.ts'

function taskContext(taskName: string) {
  return {
    taskName,
    runId: 'cleanup-test',
    traceId: 'cleanup-test',
    attempt: 1,
    signal: new AbortController().signal,
  }
}

describe('核心过期记录清理任务', () => {
  let harness: PgliteTestHarness
  const [verificationCleanup, idempotencyCleanup, webhookCleanup, sessionCleanup] = createTasks()

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(async () => {
    await harness.close()
  })

  it.effect('验证码仅清理严格早于当前时间的记录', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const expiries = [
            { identifier: 'expired', expiresAt: instantToDate(now.subtract({ seconds: 1 })) },
            { identifier: 'boundary', expiresAt: instantToDate(now) },
            { identifier: 'future', expiresAt: instantToDate(now.add({ seconds: 1 })) },
          ]
          yield* db.use((d) =>
            d.insert(verifications).values(
              expiries.map(({ identifier, expiresAt }) => ({
                identifier,
                value: 'challenge',
                expiresAt,
              })),
            ),
          )

          const run = verificationCleanup.execute({}, taskContext(verificationCleanup.name))
          assert.deepEqual(yield* run, { verifications: 1 })
          assert.sameMembers(
            yield* db
              .use((d) => d.select({ identifier: verifications.identifier }).from(verifications))
              .pipe(Effect.map((rows) => rows.map(({ identifier }) => identifier))),
            ['boundary', 'future'],
          )
          assert.deepEqual(yield* run, { verifications: 0 })
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('跨批回收过期会话及其设备绑定，保留用户、到期边界与活动会话', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const [owner] = yield* db.use((d) =>
            d
              .insert(users)
              .values({ name: '会话清理', username: 'cleanup' })
              .returning({ id: users.id }),
          )
          const userId = owner!.id
          const expired = instantToDate(now.subtract({ seconds: 1 }))
          yield* db.use((d) =>
            d.insert(sessions).values([
              ...Array.from({ length: 501 }, (_, index) => ({
                userId,
                token: `expired-${index}`,
                expiresAt: expired,
                deviceBound: true,
                publicKey: 'test',
              })),
              { userId, token: 'boundary', expiresAt: instantToDate(now) },
              { userId, token: 'future', expiresAt: instantToDate(now.add({ seconds: 1 })) },
            ]),
          )
          const run = sessionCleanup.execute({}, taskContext(sessionCleanup.name))
          assert.deepEqual(yield* run, { sessions: 501 })
          assert.deepEqual(yield* run, { sessions: 0 })
          assert.deepEqual(yield* db.use((d) => d.select({ id: users.id }).from(users)), [owner])
          assert.deepEqual(
            yield* db.use((d) =>
              d.select({ token: sessions.token }).from(sessions).orderBy(sessions.token),
            ),
            [{ token: 'boundary' }, { token: 'future' }],
          )
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('幂等键跨批清理，保留到期边界', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const base = { scope: 'ttl', requestHash: 'x' }
          const expiresAt = now.subtract({ seconds: 1 })
          yield* db.use((d) =>
            d.insert(idempotencyKeys).values([
              ...Array.from({ length: 501 }, (_, index) => ({
                ...base,
                key: `old-${index}`,
                expiresAt,
              })),
              { ...base, key: 'boundary', expiresAt: now },
            ]),
          )
          const run = idempotencyCleanup.execute({}, taskContext(idempotencyCleanup.name))
          assert.deepEqual(yield* run, { idempotencyKeys: 501 })
          assert.deepEqual(
            yield* db.use((d) => d.select({ key: idempotencyKeys.key }).from(idempotencyKeys)),
            [{ key: 'boundary' }],
          )
          assert.deepEqual(yield* run, { idempotencyKeys: 0 })
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('Webhook 保留非终态、重试和保留边界，删除已过期终态载荷并保留墓碑', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const now = yield* currentInstant
          const boundary = now.subtract({ hours: 30 * 24 })
          const receivedAt = boundary.subtract({ seconds: 1 })
          const identity = { provider: 'ttl', merchantAccount: 'm', receivedAt }
          const event = { ...identity, payload: {} }
          yield* db.use((d) =>
            d.insert(webhookEvents).values([
              { ...event, eventId: 'processed', status: 'processed' },
              { ...event, eventId: 'exhausted', status: 'failed', attempts: 5 },
              {
                ...event,
                eventId: 'retryable',
                status: 'failed',
                attempts: 4,
                failureRetryable: true,
              },
              {
                ...event,
                eventId: 'reserved',
                status: 'failed',
                attempts: 5,
                processingStartedAt: now,
              },
              {
                ...event,
                eventId: 'processing',
                status: 'processing',
                attempts: 5,
                processingStartedAt: now,
              },
              { ...event, eventId: 'received', status: 'received' },
              { ...event, eventId: 'boundary', status: 'processed', receivedAt: boundary },
            ]),
          )
          yield* db.use((d) =>
            d.insert(webhookEventDedups).values({ ...identity, eventId: 'processed' }),
          )
          const run = webhookCleanup.execute({}, taskContext(webhookCleanup.name))
          assert.deepEqual(yield* run, { webhookEvents: 2 })
          assert.sameMembers(
            yield* db
              .use((d) => d.select({ eventId: webhookEvents.eventId }).from(webhookEvents))
              .pipe(Effect.map((rows) => rows.map(({ eventId }) => eventId))),
            ['retryable', 'reserved', 'processing', 'received', 'boundary'],
          )
          assert.deepEqual(yield* db.use((d) => d.select().from(webhookEventDedups)), [
            { ...identity, eventId: 'processed' },
          ])
          assert.deepEqual(yield* run, { webhookEvents: 0 })
        }),
      )
      .pipe(Effect.provide(harness.dbLayer)),
  )
})
