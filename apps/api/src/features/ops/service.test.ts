import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Clock, Effect, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { RedisService } from '#infra/redis.layer'
import { currentInstant } from '#shared/current-instant'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, redisLayerStub } from '#testing/stubs/index'
import { instantToDate } from '@verluma/db/columns'
import {
  exportJobs,
  idempotencyKeys,
  importJobs,
  resources,
  sessions,
  storageDeleteQueue,
  userNotifications,
  users,
  verifications,
  webhookEvents,
} from '@verluma/db/schema'
import { SEED_IDS } from '@verluma/db/seed'

import {
  cleanupExpiredOpsRecords,
  invalidateAuthzCache,
  listCacheKeys,
  listWebhookEvents,
} from './service.ts'

describe('管理运维服务', () => {
  const actor: AuthenticatedUser = {
    id: SEED_IDS.userSuperAdmin,
    email: 'admin@verluma.dev',
    name: '测试管理员',
    departmentId: null,
    isSuperAdmin: true,
    isDisabled: false,
    dataScope: 'ALL',
    visibleDepartmentIds: [],
    roles: [],
  }

  it.effect('验证码键名对列表与关键词查询均不可见，并发失效返回相邻版本', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      yield* redis.set('captcha:cap:challenge:private-challenge-id', 'challenge', 60)
      yield* redis.set('captcha:cap:token:private-token-id', 'token', 60)
      const page = yield* listCacheKeys({
        namespace: 'captcha:',
        keyword: 'private-token-id',
        cursor: '0',
        limit: 10,
      })
      assert.deepStrictEqual(
        page.items.map((item) => item.key),
        ['captcha:[REDACTED:1]', 'captcha:[REDACTED:2]'],
      )
      assert.notInclude(JSON.stringify(page), 'private-')

      const versions = yield* Effect.all([invalidateAuthzCache(), invalidateAuthzCache()], {
        concurrency: 2,
      })
      assert.deepStrictEqual(
        versions
          .toSorted((a, b) => a.currentVersion - b.currentVersion)
          .map(({ previousVersion, currentVersion }) => [previousVersion, currentVersion]),
        [
          [0, 1],
          [1, 2],
        ],
      )
    }).pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(Layer.merge(redisLayerStub(), auditLayerStub())),
    ),
  )

  describe('Webhook 查询', () => {
    let harness: PgliteTestHarness
    beforeAll(async () => {
      harness = await createPgliteTestHarness()
    })
    afterAll(async () => {
      await harness.close()
    })

    it.effect('按契约排序字段和方向分页', () =>
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const receivedAt = Temporal.Instant.fromEpochMilliseconds(
              yield* Clock.currentTimeMillis,
            )
            const event = { provider: 'ordering', merchantAccount: 'test', payload: {}, receivedAt }
            yield* db.use((d) =>
              d.insert(webhookEvents).values([
                { ...event, eventId: 'multiple', attempts: 2 },
                { ...event, eventId: 'first', attempts: 0 },
                { ...event, eventId: 'single', attempts: 1 },
              ]),
            )
            const input = {
              provider: 'ordering',
              page: 1,
              pageSize: 2,
              sortBy: 'attempts',
            } as const
            const asc = yield* listWebhookEvents({ ...input, sortOrder: 'asc' })
            const desc = yield* listWebhookEvents({ ...input, sortOrder: 'desc' })
            assert.deepStrictEqual(
              asc.items.map(({ attempts }) => attempts),
              [0, 1],
            )
            assert.deepStrictEqual(
              desc.items.map(({ attempts }) => attempts),
              [2, 1],
            )
          }),
        )
        .pipe(Effect.provide(harness.dbLayer)),
    )
  })

  describe('过期记录清理', () => {
    let harness: PgliteTestHarness

    beforeAll(async () => {
      harness = await createPgliteTestHarness()
    })
    afterAll(async () => {
      await harness.close()
    })

    it.effect('跨批清理全部 TTL 表，保留边界与非终态，并持久化任务产物清理队列', () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const now = yield* currentInstant
        const cutoff = now.subtract({ hours: 90 * 24 })
        const old = cutoff.subtract({ seconds: 1 })
        const expiredAt = now.subtract({ seconds: 1 })
        const webhookCutoff = now.subtract({ hours: 30 * 24 })
        const ownerId = SEED_IDS.userSuperAdmin
        yield* db.use((d) =>
          d.insert(users).values({ id: ownerId, name: '清理测试用户', username: 'cleanup-user' }),
        )
        yield* db.use((d) =>
          d.insert(idempotencyKeys).values([
            ...Array.from({ length: 501 }, (_, i) => ({
              scope: 'ttl',
              key: `old-${i}`,
              requestHash: 'x',
              expiresAt: expiredAt,
            })),
            { scope: 'ttl', key: 'boundary', requestHash: 'x', expiresAt: now },
          ]),
        )
        const expiries = [
          { token: 'expired', expiresAt: instantToDate(expiredAt) },
          { token: 'boundary', expiresAt: instantToDate(now) },
        ]
        yield* db.use((d) =>
          d.insert(sessions).values(expiries.map((row) => ({ ...row, userId: ownerId }))),
        )
        yield* db.use((d) =>
          d.insert(verifications).values(
            expiries.map(({ token, expiresAt }) => ({
              identifier: token,
              value: 'challenge',
              expiresAt,
            })),
          ),
        )
        const hook = { provider: 'ttl', merchantAccount: 'm', payload: {}, receivedAt: old }
        yield* db.use((d) =>
          d.insert(webhookEvents).values([
            { ...hook, eventId: 'processed', status: 'processed' },
            { ...hook, eventId: 'exhausted', status: 'failed', attempts: 5 },
            { ...hook, eventId: 'retryable', status: 'failed', attempts: 4 },
            {
              ...hook,
              eventId: 'reserved',
              status: 'failed',
              attempts: 5,
              processingStartedAt: now,
            },
            { ...hook, eventId: 'processing', status: 'processing', attempts: 5 },
            { ...hook, eventId: 'received', status: 'received' },
            { ...hook, eventId: 'boundary', status: 'processed', receivedAt: webhookCutoff },
          ]),
        )
        yield* db.use((d) =>
          d.insert(userNotifications).values([
            { recipientId: ownerId, title: '过期', content: '测试消息', createdAt: old },
            { recipientId: ownerId, title: '边界', content: '测试消息', createdAt: cutoff },
          ]),
        )

        const artifact = { originalName: 'test.csv', mimeType: 'text/csv', sizeBytes: 10, ownerId }
        const [exportFile, importFile, sourceFile] = yield* db.use((d) =>
          d
            .insert(resources)
            .values([
              { ...artifact, objectKey: 'ttl/export', purpose: 'export_artifact' },
              { ...artifact, objectKey: 'ttl/import-errors', purpose: 'import_error_report' },
              { ...artifact, objectKey: 'ttl/import-source', purpose: 'import_source' },
            ])
            .returning(),
        )
        assert(exportFile && importFile && sourceFile)
        yield* db.use((d) =>
          d.insert(storageDeleteQueue).values({
            objectKey: exportFile.objectKey,
            resourceId: exportFile.id,
            reason: 'previous',
            attempts: 2,
          }),
        )
        const exportJob = { ownerId, jobType: 'users' } as const
        yield* db.use((d) =>
          d.insert(exportJobs).values([
            { ...exportJob, completedAt: old, status: 'succeeded', resourceId: exportFile.id },
            { ...exportJob, completedAt: old, status: 'running' },
            { ...exportJob, completedAt: cutoff, status: 'failed' },
          ]),
        )
        const importJob = {
          ownerId,
          jobType: 'users',
          originalFilename: 'test.csv',
          sourceObjectKey: sourceFile.objectKey,
          sourceEtag: 'cleanup-test-etag',
          sourceResourceId: sourceFile.id,
        } as const
        yield* db.use((d) =>
          d.insert(importJobs).values([
            {
              ...importJob,
              completedAt: old,
              status: 'partial_failed',
              errorResourceId: importFile.id,
            },
            { ...importJob, completedAt: old, status: 'pending' },
            { ...importJob, status: 'failed' },
          ]),
        )

        assert.deepEqual(yield* cleanupExpiredOpsRecords(), {
          idempotencyKeys: 501,
          sessions: 1,
          verifications: 1,
          webhookEvents: 2,
          notifications: 1,
          exportJobs: 1,
          importJobs: 1,
        })
        assert.deepEqual(
          yield* db.use((d) => d.select({ key: idempotencyKeys.key }).from(idempotencyKeys)),
          [{ key: 'boundary' }],
        )
        assert.deepEqual(yield* db.use((d) => d.select({ token: sessions.token }).from(sessions)), [
          { token: 'boundary' },
        ])
        assert.deepEqual(
          yield* db.use((d) =>
            d.select({ identifier: verifications.identifier }).from(verifications),
          ),
          [{ identifier: 'boundary' }],
        )
        assert.sameDeepMembers(
          yield* db.use((d) => d.select({ eventId: webhookEvents.eventId }).from(webhookEvents)),
          [
            { eventId: 'retryable' },
            { eventId: 'reserved' },
            { eventId: 'processing' },
            { eventId: 'received' },
            { eventId: 'boundary' },
          ],
        )
        assert.deepEqual(
          yield* db.use((d) =>
            d.select({ title: userNotifications.title }).from(userNotifications),
          ),
          [{ title: '边界' }],
        )
        assert.sameDeepMembers(
          yield* db.use((d) => d.select({ status: exportJobs.status }).from(exportJobs)),
          [{ status: 'running' }, { status: 'failed' }],
        )
        assert.sameDeepMembers(
          yield* db.use((d) => d.select({ status: importJobs.status }).from(importJobs)),
          [{ status: 'pending' }, { status: 'failed' }],
        )
        const files = yield* db.use((d) => d.select().from(resources))
        assert.sameMembers(
          files.filter((file) => file.deletedAt !== null).map((file) => file.id),
          [exportFile.id, importFile.id],
        )
        const queued = yield* db.use((d) => d.select().from(storageDeleteQueue))
        assert.sameDeepMembers(
          queued.map(({ objectKey, resourceId, reason, attempts }) => ({
            objectKey,
            resourceId,
            reason,
            attempts,
          })),
          [
            {
              objectKey: exportFile.objectKey,
              resourceId: exportFile.id,
              reason: 'previous',
              attempts: 2,
            },
            {
              objectKey: importFile.objectKey,
              resourceId: importFile.id,
              reason: 'job_retention',
              attempts: 0,
            },
          ],
        )
        assert.isTrue(
          Object.values(yield* cleanupExpiredOpsRecords()).every((deleted) => deleted === 0),
        )
      }).pipe(
        Effect.provide(harness.dbLayer),
        Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
      ),
    )

    it.effect('写入产物队列失败时回滚资源软删与任务删除，恢复后可重试', () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const now = yield* currentInstant
        const ownerId = SEED_IDS.userSuperAdmin
        yield* db.use((d) =>
          d.insert(users).values({ id: ownerId, name: '清理测试用户', username: 'cleanup-user' }),
        )
        const [file] = yield* db.use((d) =>
          d
            .insert(resources)
            .values({
              objectKey: 'ttl/rollback',
              originalName: 'test.csv',
              mimeType: 'text/csv',
              sizeBytes: 10,
              ownerId,
            })
            .returning(),
        )
        assert.isDefined(file)
        yield* db.use((d) =>
          d.insert(exportJobs).values({
            ownerId,
            jobType: 'users',
            resourceId: file.id,
            status: 'succeeded',
            completedAt: now.subtract({ hours: 91 * 24 }),
          }),
        )
        yield* Effect.promise(() =>
          harness.pg.exec(
            "ALTER TABLE storage_delete_queue ADD CONSTRAINT reject_test_object CHECK (object_key <> 'ttl/rollback')",
          ),
        )
        const error = yield* Effect.flip(cleanupExpiredOpsRecords()).pipe(
          Effect.ensuring(
            Effect.promise(() =>
              harness.pg.exec(
                'ALTER TABLE storage_delete_queue DROP CONSTRAINT reject_test_object',
              ),
            ),
          ),
        )
        assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
        assert.lengthOf(yield* db.use((d) => d.select().from(exportJobs)), 1)
        const [unchanged] = yield* db.use((d) =>
          d.select().from(resources).where(eq(resources.id, file.id)),
        )
        assert.isNull(unchanged?.deletedAt)
        assert.isEmpty(yield* db.use((d) => d.select().from(storageDeleteQueue)))
        assert.strictEqual((yield* cleanupExpiredOpsRecords()).exportJobs, 1)
      }).pipe(
        Effect.provide(harness.dbLayer),
        Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
      ),
    )
  })
})
