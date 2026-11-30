import { and, asc, count, desc, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListWebhookEventsInput } from '@verluma/contract'
import { webhookEvents } from '@verluma/db/schema'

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
      webhookEvents.lastError,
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
