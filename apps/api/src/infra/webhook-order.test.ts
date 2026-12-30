import { assert, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { Clock, Effect, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'
import { z } from 'zod'

import { appError } from '#shared/errors'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/index'
import { webhookEvents } from '@verluma/db/schema'

import { DbService, type DbServiceShape } from './db.layer.ts'
import { WebhookService, type WebhookEventProcessor } from './webhook.layer.ts'

// 接入文档的最小例子。假定每单只允许一次支付和一次全额退款，版本号由上游按订单递增。
const orderChange = z.object({
  orderId: z.string().min(1).max(64),
  kind: z.enum(['paid', 'refunded']),
  version: z.int().positive().max(2147483647),
})

function orderProcessor(db: DbServiceShape): WebhookEventProcessor {
  return ({ provider, merchantAccount, payload }) =>
    db.withTransaction(
      Effect.gen(function* () {
        const change = orderChange.safeParse(payload)
        if (!change.success) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '订单报文无效' })
        }
        const { orderId, kind, version } = change.data
        const [order] = yield* db.executeRows<{ status: string; version: number }>(sql`
        SELECT status, version FROM example_orders
        WHERE provider = ${provider} AND merchant = ${merchantAccount} AND order_id = ${orderId}
        FOR UPDATE`)
        if (!order) {
          return yield* Effect.fail(new Error('等待订单创建'))
        }
        if (version < order.version) {
          return
        }
        // 先登记业务键。后续校验或更新失败时它也回滚，补齐前置事件后可再次尝试。
        const [entry] = yield* db.executeRows(sql`
        INSERT INTO example_entries (provider, merchant, order_id, kind)
        VALUES (${provider}, ${merchantAccount}, ${orderId}, ${kind})
        ON CONFLICT (provider, merchant, order_id, kind) DO NOTHING RETURNING kind`)
        if (!entry) {
          return
        }
        if (kind === 'refunded' && order.status === 'pending') {
          return yield* Effect.fail(new Error('等待支付入账'))
        }
        const expected = kind === 'paid' ? 'pending' : 'paid'
        const [updated] = yield* db.executeRows(sql`
        UPDATE example_orders SET status = ${kind}, version = ${version}
        WHERE provider = ${provider} AND merchant = ${merchantAccount} AND order_id = ${orderId}
          AND status = ${expected} AND version < ${version}
        RETURNING order_id`)
        if (!updated) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '订单状态或版本冲突' })
        }
      }),
    )
}

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
})
afterAll(() => harness.close())

it.effect('订单示例：跨事件并发去重、提交后重投、先退款后支付和永久错误', () =>
  Effect.gen(function* () {
    const db = yield* DbService
    yield* db.withTransaction(
      Effect.gen(function* () {
        yield* db.executeRows(sql`CREATE TEMP TABLE example_orders (
        provider text, merchant text, order_id text, status text NOT NULL, version integer NOT NULL,
        PRIMARY KEY (provider, merchant, order_id))`)
        yield* db.executeRows(sql`CREATE TEMP TABLE example_entries (
        provider text, merchant text, order_id text, kind text,
        PRIMARY KEY (provider, merchant, order_id, kind))`)
        yield* db.executeRows(sql`INSERT INTO example_orders VALUES
        ('demo','shop','A','pending',0), ('demo','shop','B','pending',0)`)
      }),
    )
    const process = orderProcessor(db)
    const layer = WebhookService.layer({
      onProcess: (event) =>
        process(event).pipe(
          Effect.andThen(
            event.eventId === 'lost-ack' && event.attempts === 1
              ? Effect.fail(new Error('业务事务提交后未确认'))
              : Effect.void,
          ),
        ),
    }).pipe(Layer.provide([harness.dbLayer, createHatchetStub().layer]))
    const receive = Effect.fnUntraced(function* (
      eventId: string,
      orderId: string,
      kind: string,
      version: number,
    ) {
      const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      const [row] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values({
            provider: 'demo',
            merchantAccount: 'shop',
            eventId,
            receivedAt: now,
            payload: { orderId, kind, version },
          })
          .returning({ id: webhookEvents.id }),
      )
      return row!.id
    })
    const state = (id: string) =>
      db.executeRows(sql`
      SELECT status, version, (SELECT count(*)::int FROM example_entries WHERE order_id = ${id}) AS entries
      FROM example_orders WHERE order_id = ${id}`)
    const retryable = (id: string) =>
      db.use((d) =>
        d
          .select({ retryable: webhookEvents.failureRetryable })
          .from(webhookEvents)
          .where(eq(webhookEvents.id, id)),
      )

    yield* Effect.gen(function* () {
      const webhook = yield* WebhookService
      const a1 = yield* receive('payment-1', 'A', 'paid', 1)
      const a2 = yield* receive('payment-2', 'A', 'paid', 1)
      const results = yield* Effect.all([webhook.processEvent(a1), webhook.processEvent(a2)], {
        concurrency: 2,
      })
      assert.deepEqual(results, [{ outcome: 'processed' }, { outcome: 'processed' }])
      assert.deepEqual(yield* state('A'), [{ status: 'paid', version: 1, entries: 1 }])

      const refund = yield* receive('early-refund', 'B', 'refunded', 2)
      yield* Effect.flip(webhook.processEvent(refund))
      assert.deepEqual(yield* retryable(refund), [{ retryable: true }])
      assert.deepEqual(yield* state('B'), [{ status: 'pending', version: 0, entries: 0 }])
      const paid = yield* receive('lost-ack', 'B', 'paid', 1)
      yield* Effect.flip(webhook.processEvent(paid))
      assert.deepEqual(yield* state('B'), [{ status: 'paid', version: 1, entries: 1 }])
      assert.deepEqual(yield* webhook.processEvent(paid), { outcome: 'processed' })
      assert.deepEqual(yield* state('B'), [{ status: 'paid', version: 1, entries: 1 }])
      assert.deepEqual(yield* webhook.processEvent(refund), { outcome: 'processed' })
      const stale = yield* receive('stale', 'B', 'paid', 1)
      assert.deepEqual(yield* webhook.processEvent(stale), { outcome: 'processed' })
      assert.deepEqual(yield* state('B'), [{ status: 'refunded', version: 2, entries: 2 }])

      const invalid = yield* receive('invalid', 'A', 'refunded', 1)
      assert.propertyVal(
        yield* Effect.flip(webhook.processEvent(invalid)),
        'code',
        'UNPROCESSABLE_ENTITY',
      )
      assert.deepEqual(yield* retryable(invalid), [{ retryable: false }])
      assert.deepEqual(yield* state('A'), [{ status: 'paid', version: 1, entries: 1 }])
      assert.equal((yield* webhook.reconcileStaleEvents({ staleAfterMs: 0 })).requeued, 0)
    }).pipe(Effect.provide(layer))
  }).pipe(Effect.provide(harness.dbLayer)),
)
