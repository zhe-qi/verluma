import { and, asc, count, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListWebhookEventsInput } from '@verluma/contract'
import {
  exportJobs,
  idempotencyKeys,
  importJobs,
  resources,
  sessions,
  storageDeleteQueue,
  userNotifications,
  verifications,
  webhookEvents,
} from '@verluma/db/schema'

const WEBHOOK_SORT_COLUMNS = {
  receivedAt: webhookEvents.receivedAt,
  processedAt: webhookEvents.processedAt,
  attempts: webhookEvents.attempts,
  status: webhookEvents.status,
} as const

/** 按契约允许的字段排序，以主键作为同值记录的稳定次序。 */
export const listWebhookEventsRepo = Effect.fnUntraced(function* (input: ListWebhookEventsInput) {
  const db = yield* DbService
  const orderBy = input.sortOrder === 'asc' ? asc : desc
  const sortColumn = WEBHOOK_SORT_COLUMNS[input.sortBy ?? 'receivedAt']
  const whereClause = and(
    input.provider ? eq(webhookEvents.provider, input.provider) : undefined,
    input.status ? eq(webhookEvents.status, input.status) : undefined,
    input.merchantAccount ? eq(webhookEvents.merchantAccount, input.merchantAccount) : undefined,
    keywordFilter(input.keyword, [
      webhookEvents.eventId,
      webhookEvents.provider,
      webhookEvents.merchantAccount,
    ]),
  )

  const entries = yield* db.use((d) =>
    d
      .select({
        id: webhookEvents.id,
        provider: webhookEvents.provider,
        merchantAccount: webhookEvents.merchantAccount,
        eventId: webhookEvents.eventId,
        status: webhookEvents.status,
        attempts: webhookEvents.attempts,
        lastError: webhookEvents.lastError,
        receivedAt: webhookEvents.receivedAt,
        processedAt: webhookEvents.processedAt,
        totalCount: windowTotalCountSql(),
      })
      .from(webhookEvents)
      .where(whereClause)
      .orderBy(orderBy(sortColumn), orderBy(webhookEvents.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(
    entries.map(({ totalCount, ...row }) => ({ row, totalCount })),
    input.page,
    () =>
      db
        .use((d) => d.select({ total: count() }).from(webhookEvents).where(whereClause))
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

/** 按主键查询单条完整 Webhook 事件（含原始 `payload`），查无返回 `null`。 */
export const findWebhookEventByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d.select().from(webhookEvents).where(eq(webhookEvents.id, id)).limit(1),
  )
  return rows[0] ?? null
})

const TTL_TABLES = {
  idempotencyKeys: { table: idempotencyKeys, timestamp: idempotencyKeys.expiresAt },
  sessions: { table: sessions, timestamp: sessions.expiresAt },
  verifications: { table: verifications, timestamp: verifications.expiresAt },
  notifications: { table: userNotifications, timestamp: userNotifications.createdAt },
} as const

export const deleteExpiredRowsBatchRepo = Effect.fnUntraced(function* (
  target: keyof typeof TTL_TABLES,
  cutoff: Temporal.Instant,
  batchLimit: number,
) {
  const db = yield* DbService
  const { table, timestamp } = TTL_TABLES[target]
  const deleted = yield* db.executeRows<{ id: string }>(sql`
    WITH victims AS (
      SELECT ${table.id} FROM ${table}
      WHERE ${timestamp} < ${cutoff.toString()}::timestamptz
      ORDER BY ${timestamp}, ${table.id}
      LIMIT ${batchLimit}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${table} USING victims
    WHERE ${table.id} = victims.id
    RETURNING ${table.id}
  `)
  return deleted.length
})

export const deleteExpiredJobsBatchRepo = Effect.fnUntraced(function* (
  target: 'exports' | 'imports',
  cutoff: Temporal.Instant,
  now: Temporal.Instant,
  batchLimit: number,
) {
  const db = yield* DbService
  const table = target === 'exports' ? exportJobs : importJobs
  const resourceId = target === 'exports' ? exportJobs.resourceId : importJobs.errorResourceId
  const terminal =
    target === 'exports'
      ? inArray(exportJobs.status, ['succeeded', 'failed'])
      : inArray(importJobs.status, ['succeeded', 'partial_failed', 'failed'])

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const jobs = yield* db.use((d) =>
        d
          .select({ id: table.id, resourceId })
          .from(table)
          .where(and(lt(table.completedAt, cutoff), terminal))
          .orderBy(asc(table.completedAt), asc(table.id))
          .limit(batchLimit)
          .for('update', { skipLocked: true }),
      )
      if (jobs.length === 0) {
        return 0
      }

      const resourceIds = jobs.flatMap((job) => (job.resourceId === null ? [] : [job.resourceId]))
      if (resourceIds.length > 0) {
        const retired = yield* db.use((d) =>
          d
            .update(resources)
            .set({ deletedAt: now, updatedAt: now })
            .where(and(inArray(resources.id, resourceIds), isNull(resources.deletedAt)))
            .returning({ resourceId: resources.id, objectKey: resources.objectKey }),
        )
        if (retired.length > 0) {
          yield* db.use((d) =>
            d
              .insert(storageDeleteQueue)
              .values(retired.map((row) => ({ ...row, reason: 'job_retention' })))
              .onConflictDoNothing({ target: storageDeleteQueue.objectKey }),
          )
        }
      }
      const result = yield* db.use((d) =>
        d.delete(table).where(
          inArray(
            table.id,
            jobs.map((job) => job.id),
          ),
        ),
      )
      return result.rowCount
    }),
  )
})
