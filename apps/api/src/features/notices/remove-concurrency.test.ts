import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { Effect, Layer } from 'effect'

import { markMyNoticeRead } from '#features/notifications/service'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { CurrentActor } from '#shared/request-context'
import { postgresAuditLayer, whileWriterHoldsLock } from '#testing/postgres-lock'
import { auditLogs, noticeReads, notices, users } from '@verluma/db/schema'

import {
  getNoticeById,
  publishNotice,
  removeNotice,
  revokeNotice,
  updateNotice,
} from './service.ts'

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 公告并发写入', () => {
  it.effect('已读先提交时，撤回响应和审计都计入该回执', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const id = randomUUID()
      yield* Effect.acquireRelease(
        db.use((d) =>
          d.insert(notices).values({
            id,
            title: '先读后撤',
            content: '正文',
            status: 'published',
            publishedAt: sql`now()`,
          }),
        ),
        () => db.use((d) => d.delete(notices).where(eq(notices.id, id))).pipe(Effect.orDie),
      )
      const revoked = yield* whileWriterHoldsLock(markMyNoticeRead(id), revokeNotice(id))
      const logs = yield* db.use((d) =>
        d
          .select({ after: auditLogs.afterSnapshot })
          .from(auditLogs)
          .where(and(eq(auditLogs.resourceId, id), eq(auditLogs.action, 'notice:revoke'))),
      )
      assert.equal(revoked.readCount, 1)
      assert.lengthOf(logs, 1)
      assert.include(logs[0]?.after, { id, status: 'revoked', readCount: 1 })
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(postgresAuditLayer(pgUrl!), AuthzService.layer)),
    ),
  )

  it.effect('等待撤回和软删除提交后拒绝标记已读，不留下回执', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const id = randomUUID()
      yield* Effect.acquireRelease(
        db.use((d) =>
          d.insert(notices).values({
            id,
            title: '并发撤回',
            content: '正文',
            status: 'published',
            publishedAt: sql`now()`,
          }),
        ),
        () => db.use((d) => d.delete(notices).where(eq(notices.id, id))).pipe(Effect.orDie),
      )
      const result = yield* whileWriterHoldsLock(
        revokeNotice(id).pipe(Effect.andThen(removeNotice(id))),
        Effect.flip(markMyNoticeRead(id)),
      )
      assert.include(result, { code: 'NOT_FOUND', status: 404 })
      assert.isEmpty(
        yield* db.use((d) => d.select().from(noticeReads).where(eq(noticeReads.noticeId, id))),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(postgresAuditLayer(pgUrl!), AuthzService.layer)),
    ),
  )

  it.effect('等待编辑提交后记录实际删除的版本，已发布和重复删除均不新增删除审计', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const actor = yield* CurrentActor
      const id = randomUUID()
      const publishedId = randomUUID()
      const repeatedId = randomUUID()
      const ids = [id, publishedId, repeatedId]
      yield* Effect.acquireRelease(
        db.use((d) =>
          d.insert(notices).values(ids.map((id) => ({ id, title: 'v0', content: '并发测试' }))),
        ),
        () => db.use((d) => d.delete(notices).where(inArray(notices.id, ids))).pipe(Effect.orDie),
      )
      const removed = yield* whileWriterHoldsLock(
        updateNotice({ id, title: 'v1' }),
        removeNotice(id),
      )
      assert.deepEqual(removed, { id, deleted: true })
      const published = yield* whileWriterHoldsLock(
        publishNotice(publishedId, (yield* getNoticeById(publishedId)).version),
        Effect.flip(removeNotice(publishedId)),
      )
      assert.include(published, { status: 409, code: 'STATE_TRANSITION_CONFLICT' })
      const repeated = yield* whileWriterHoldsLock(
        removeNotice(repeatedId),
        Effect.flip(removeNotice(repeatedId)),
      )
      assert.include(repeated, { status: 404, code: 'NOT_FOUND' })

      const denied = yield* whileWriterHoldsLock(
        db.use((d) => d.update(users).set({ status: 'disabled' }).where(eq(users.id, actor.id))),
        Effect.flip(removeNotice(publishedId)),
        db.use((d) =>
          d
            .select()
            .from(notices)
            .where(eq(notices.id, publishedId))
            .for('update', { noWait: true }),
        ),
      )
      assert.include(denied, { status: 403, code: 'ACCOUNT_DISABLED' })

      const rows = yield* db.use((d) => d.select().from(notices).where(inArray(notices.id, ids)))
      const deleted = rows.find((row) => row.id === id)
      assert.equal(deleted?.title, 'v1')
      assert.exists(deleted?.deletedAt)
      assert.exists(rows.find((row) => row.id === repeatedId)?.deletedAt)
      assert.include(
        rows.find((row) => row.id === publishedId),
        { status: 'published', deletedAt: null },
      )
      const logs = yield* db.use((d) =>
        d
          .select()
          .from(auditLogs)
          .where(and(inArray(auditLogs.resourceId, ids), eq(auditLogs.action, 'notice:delete'))),
      )
      assert.sameMembers(
        logs.map((log) => log.resourceId),
        [id, repeatedId],
      )
      const audit = logs.find((log) => log.resourceId === id)
      assert.equal(audit?.actorId, actor.id)
      assert.include(audit?.beforeSnapshot, { id, title: 'v1', status: 'draft' })
      assert.isNull(audit?.afterSnapshot)
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(postgresAuditLayer(pgUrl!), AuthzService.layer)),
    ),
  )
})
