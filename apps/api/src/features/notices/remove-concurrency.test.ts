import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { and, eq, inArray } from 'drizzle-orm'
import { Effect, Layer } from 'effect'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { CurrentActor } from '#shared/request-context'
import { postgresAuditLayer, whileWriterHoldsLock } from '#testing/postgres-lock'
import { auditLogs, notices, users } from '@verluma/db/schema'

import { publishNotice, removeNotice, updateNotice } from './service.ts'

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']

describe.skipIf(!pgUrl)('PostgreSQL 并发删除公告', () => {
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
        publishNotice(publishedId),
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
