import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { Deferred, Effect, Fiber, Layer, Logger } from 'effect'
import { afterAll, beforeAll, beforeEach } from 'vitest'
import { z } from 'zod'

import { CurrentRequestContext } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { outboxEvents, webhookEventDedups, webhookEvents } from '@verluma/db/schema'
import { createWideEventCollector, CurrentWideEvent, withWideEvent } from '@verluma/runtime'

import { CurrentTx, DbService } from './db.layer.ts'
import { defineTaskDescriptor, HatchetService } from './hatchet.layer.ts'
import { claimWorkflowIntents, finishWorkflowIntent } from './outbox.repo.ts'
import { createOutboxDispatchTask, recordWorkflowIntents } from './outbox.ts'
import {
  createWebhookHatchetTasks,
  WEBHOOK_PROCESS_TASK_DESC,
  WebhookService,
} from './webhook.layer.ts'

describe('事务性工作流投递', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  beforeEach(() => harness.truncateAllTables())
  afterAll(async () => {
    await harness.close()
  })

  it.effect('待投递意图按任务名和去重键合并，无键时逐条保留，投递后允许复用键', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const hatchet = yield* HatchetService
      const subjectId = randomUUID()
      const inputSchema = z.object({ version: z.int(), outboxEventId: z.uuid() })
      const task = defineTaskDescriptor('probe.changed', inputSchema)
      const otherTask = defineTaskDescriptor('probe.audit', inputSchema)
      const intent = (version: number, dedupeKey: string | null) => ({
        subjectId,
        dedupeKey,
        input: { version },
      })
      const inserted = yield* recordWorkflowIntents(db, hatchet, task, [
        intent(1, 'revision-1'),
        intent(9, 'revision-1'),
        intent(2, 'revision-2'),
        intent(3, null),
        intent(4, null),
      ])
      assert.lengthOf(inserted, 4)
      const rows = yield* db.use((d) => d.select().from(outboxEvents))
      assert.sameMembers(
        rows.map((row) => row.input['version']),
        [1, 2, 3, 4],
      )
      assert.strictEqual(new Set(rows.map((row) => row.id)).size, 4)
      const duplicate = { ...intent(5, 'revision-1'), subjectId: randomUUID() }
      assert.isEmpty(yield* recordWorkflowIntents(db, hatchet, task, [duplicate]))
      assert.lengthOf(yield* recordWorkflowIntents(db, hatchet, otherTask, [duplicate]), 1)
      const claimed = yield* claimWorkflowIntents(db, [task.name])
      const first = claimed.find((row) => row.input['version'] === 1)!
      assert.lengthOf(yield* finishWorkflowIntent(db, first, null), 1)
      assert.lengthOf(yield* recordWorkflowIntents(db, hatchet, task, [intent(6, 'revision-1')]), 1)
    }).pipe(Effect.provide([harness.dbLayer, createHatchetStub(false).layer])),
  )

  it.effect('回调收单的外层事务回滚时，墓碑、事件与投递意图一起撤销', () => {
    const hatchet = createHatchetStub()
    const provider = 'rollback'
    const layer = WebhookService.layer({
      onProcess: () => Effect.void,
      adapters: [
        {
          provider,
          verifyAndParse: () => ({
            ok: true,
            event: { eventId: 'rollback', merchantAccount: 'test', payload: {} },
          }),
          acceptedReply: () => ({ status: 204, body: '' }),
        },
      ],
    }).pipe(Layer.provide([harness.dbLayer, hatchet.layer]))
    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const result = yield* db
        .withTransaction(
          Effect.gen(function* () {
            const response = yield* webhook.handleIncoming({
              provider,
              traceId: 'rollback',
              rawBody: Buffer.alloc(0),
              headers: {},
            })
            assert.strictEqual(response.status, 204)
            const rows = yield* db.use((d) => d.select().from(outboxEvents))
            assert.lengthOf(rows, 1)
            assert.isNull(rows[0]!.deliveredAt)
            return yield* Effect.fail('rollback')
          }),
        )
        .pipe(Effect.flip)
      assert.strictEqual(result, 'rollback')
      assert.isEmpty(yield* db.use((d) => d.select().from(webhookEvents)))
      assert.isEmpty(yield* db.use((d) => d.select().from(webhookEventDedups)))
      assert.isEmpty(yield* db.use((d) => d.select().from(outboxEvents)))
      assert.isEmpty(hatchet.controller.enqueued)
    }).pipe(Effect.provide([layer, harness.dbLayer]))
  })

  it.effect('收单高峰仅占用四个后台投递，停机中断在途任务，积压与过期租约都可补投', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const engine = yield* HatchetService
      const full = yield* Deferred.make<void>()
      const seen: unknown[] = []
      let active = 0
      const stalled = Layer.succeed(
        HatchetService,
        HatchetService.of({
          ...engine,
          runNoWait: (_, __, options) =>
            Effect.gen(function* () {
              seen.push([
                yield* CurrentTx,
                yield* CurrentWideEvent,
                yield* CurrentRequestContext,
                options?.traceId,
              ])
              active++
              if (active === 4) {
                yield* Deferred.succeed(full, undefined)
              }
              return yield* Effect.never.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    active--
                  }),
                ),
              )
            }),
        }),
      )
      const provider = 'burst'
      const layer = WebhookService.layer({
        adapters: [
          {
            provider,
            verifyAndParse: ({ rawBody }) => ({
              ok: true,
              event: { eventId: rawBody.toString(), merchantAccount: 'm', payload: {} },
            }),
            acceptedReply: () => ({ status: 204, body: '' }),
          },
        ],
        onProcess: () => Effect.void,
      }).pipe(Layer.provide([harness.dbLayer, stalled]))
      const traceId = 'burst-trace'
      const wide = createWideEventCollector({
        kind: 'job',
        jobName: 'test',
        traceId,
        startedAtMs: 0,
      })
      yield* Effect.gen(function* () {
        const webhook = yield* WebhookService
        // 超过队列容量，所有请求都必须在引擎确认前返回。
        for (let i = 0; i < 40; i++) {
          const reply = yield* withWideEvent(
            wide,
            webhook.handleIncoming({
              provider,
              traceId,
              headers: {},
              rawBody: Buffer.from(String(i)),
            }),
          ).pipe(
            Effect.provideService(CurrentRequestContext, {
              traceId,
              ipAddress: null,
              userAgent: null,
              authMode: 'public',
              sessionId: null,
              user: null,
            }),
          )
          assert.equal(reply.status, 204)
        }
        yield* Deferred.await(full)
        assert.equal(active, 4)
        assert.deepEqual(
          seen,
          Array.from({ length: 4 }, () => [undefined, undefined, undefined, traceId]),
        )
      }).pipe(Effect.provide(layer))
      assert.equal(active, 0)
      const rows = yield* db.use((d) => d.select().from(outboxEvents))
      assert.lengthOf(rows, 40)
      assert.lengthOf(
        rows.filter((r) => r.attempts === 1),
        4,
      )
      assert.isTrue(rows.every((r) => r.deliveredAt === null))
      const tick = createOutboxDispatchTask([WEBHOOK_PROCESS_TASK_DESC])
      const dispatch = tick.execute(
        {},
        {
          taskName: tick.name,
          traceId,
          attempt: 1,
          runId: 'recovery',
          signal: new AbortController().signal,
        },
      )
      assert.deepEqual(yield* dispatch, { delivered: 32 })
      assert.deepEqual(yield* dispatch, { delivered: 4 })
      yield* db.executeRows(
        sql`UPDATE outbox_events SET next_attempt_at = now() WHERE delivered_at IS NULL`,
      )
      assert.deepEqual(yield* dispatch, { delivered: 4 })
      assert.deepEqual(yield* dispatch, { delivered: 0 })
    }).pipe(Effect.provide([harness.dbLayer, createHatchetStub().layer])),
  )

  it.effect('引擎接单后确认写入失败，新投递器重发同一意图，Webhook 业务只执行一次', () => {
    const failed = Promise.withResolvers<void>()
    const logger = Logger.make(({ message }) => {
      if (String(message).includes('后台投递异常')) {
        failed.resolve()
      }
    })
    const firstEngine = createHatchetStub()
    const restartedEngine = createHatchetStub()
    const processed: string[] = []
    const provider = 'lost-ack'
    const adapter = {
      provider,
      verifyAndParse: () => ({
        ok: true as const,
        event: { eventId: 'once', merchantAccount: 'test', payload: {} },
      }),
      acceptedReply: () => ({ status: 204, body: '' }),
    }
    const webhookLayer = WebhookService.layer({
      adapters: [adapter],
      onProcess: (event) =>
        Effect.sync(() => {
          processed.push(event.id)
        }),
    }).pipe(Layer.provide([harness.dbLayer, firstEngine.layer]))
    const [consume] = createWebhookHatchetTasks()
    const tick = createOutboxDispatchTask([WEBHOOK_PROCESS_TASK_DESC])
    const ctx = {
      taskName: tick.name,
      traceId: 'lost-ack',
      runId: 'restart',
      attempt: 1,
      signal: new AbortController().signal,
    }
    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      yield* Effect.acquireUseRelease(
        Effect.promise(() =>
          harness.pg.exec(
            'ALTER TABLE outbox_events ADD CONSTRAINT probe_ack CHECK (delivered_at IS NULL)',
          ),
        ),
        () =>
          webhook
            .handleIncoming({
              provider,
              traceId: ctx.traceId,
              rawBody: Buffer.alloc(0),
              headers: {},
            })
            .pipe(Effect.andThen(Effect.promise(() => failed.promise))),
        () =>
          Effect.promise(() =>
            harness.pg.exec('ALTER TABLE outbox_events DROP CONSTRAINT probe_ack'),
          ),
      )
      assert.lengthOf(firstEngine.controller.enqueued, 1)
      const original = firstEngine.controller.enqueued[0]!
      const [row] = yield* db.use((d) => d.select().from(outboxEvents))
      assert.strictEqual(row?.id, original.input['outboxEventId'])
      assert.isNull(row?.deliveredAt)
      assert.deepEqual(yield* consume.execute(original.input, ctx), { outcome: 'processed' })
      yield* db.use((d) =>
        d
          .update(outboxEvents)
          .set({ nextAttemptAt: sql`now()` })
          .where(eq(outboxEvents.id, row!.id)),
      )
      assert.deepEqual(yield* tick.execute({}, ctx), { delivered: 1 })
      const repeated = restartedEngine.controller.enqueued[0]!
      assert.deepEqual(repeated.input, original.input)
      assert.strictEqual(repeated.traceId, ctx.traceId)
      assert.deepEqual(yield* consume.execute(repeated.input, ctx), { outcome: 'skipped' })
      assert.deepEqual(processed, [row!.subjectId])
    }).pipe(
      Effect.provide([harness.dbLayer, webhookLayer, restartedEngine.layer]),
      Effect.provide(Logger.layer([logger])),
    )
  })

  it.effect('领取过期后可再次投递；旧版本的确认和失败回写均无效', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const task = defineTaskDescriptor('probe.expired', z.object({ outboxEventId: z.uuid() }))
      const [intent] = yield* db.use((d) =>
        d
          .insert(outboxEvents)
          .values({ subjectId: randomUUID(), taskName: task.name, input: {} })
          .returning(),
      )
      const [first] = yield* claimWorkflowIntents(db, [task.name])
      assert.strictEqual(first?.id, intent!.id)
      assert.isEmpty(yield* claimWorkflowIntents(db, [task.name]))
      yield* db.use((d) =>
        d
          .update(outboxEvents)
          .set({ nextAttemptAt: sql`now()` })
          .where(eq(outboxEvents.id, first!.id)),
      )
      const ctx = {
        taskName: 'system.outbox.dispatch',
        runId: 'probe',
        traceId: 'outbox',
        attempt: 1,
        signal: new AbortController().signal,
      }
      // 没有装配目标工作流，持久意图仍可供启用该模块的 Worker 领取。
      const tick = Effect.fnUntraced(function* (enabled: boolean, idle: boolean) {
        const wide = createWideEventCollector({
          kind: 'job',
          traceId: ctx.traceId,
          jobName: ctx.taskName,
          startedAtMs: 0,
        })
        const dispatch = createOutboxDispatchTask(enabled ? [task] : [])
        const result = yield* withWideEvent(wide, dispatch.execute({}, ctx))
        assert.strictEqual(wide.finalize(10).fields['jobIdle'], idle ? true : undefined)
        return result
      })
      assert.deepEqual(yield* tick(false, false), { delivered: 0 })
      assert.deepEqual(yield* tick(true, false), { delivered: 1 })
      assert.deepEqual(yield* tick(true, true), { delivered: 0 })
      assert.isEmpty(yield* finishWorkflowIntent(db, first!, null))
      assert.isEmpty(yield* finishWorkflowIntent(db, first!, '过期回写'))
      const [final] = yield* db.use((d) =>
        d.select().from(outboxEvents).where(eq(outboxEvents.id, intent!.id)),
      )
      assert.strictEqual(final?.attempts, 2)
      assert.isNotNull(final?.deliveredAt)
      assert.isNull(final?.lastError)
    }).pipe(Effect.provide([harness.dbLayer, createHatchetStub().layer])),
  )
})

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']
describe.skipIf(!pgUrl)('PostgreSQL 独立连接领取', () => {
  it.effect('扫描跳过另一事务持锁的行，旧租约不能确认已被接管的行', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const name = 'probe.' + randomUUID()
      const firstId = randomUUID()
      const secondId = randomUUID()
      yield* Effect.acquireUseRelease(
        db.use((d) =>
          d
            .insert(outboxEvents)
            .values(
              [firstId, secondId].map((id) => ({ id, taskName: name, subjectId: id, input: {} })),
            ),
        ),
        () =>
          Effect.gen(function* () {
            // 在持锁事务之前创建竞争者，保证它独立从连接池借用连接。
            const locked = yield* Deferred.make<void>()
            const contender = yield* Effect.forkChild(
              Effect.gen(function* () {
                yield* Deferred.await(locked)
                const claims = yield* claimWorkflowIntents(db, [name])
                assert.deepEqual(
                  claims.map((row) => row.id),
                  [secondId],
                )
                const first = claims[0]!
                yield* db.executeRows(
                  sql`UPDATE outbox_events SET next_attempt_at = now() WHERE id = ${secondId}`,
                )
                const [replacement] = yield* claimWorkflowIntents(db, [name])
                assert.strictEqual(replacement?.attempts, 2)
                assert.isEmpty(yield* finishWorkflowIntent(db, first, null))
                assert.isEmpty(yield* finishWorkflowIntent(db, first, '旧尝试'))
                assert.lengthOf(yield* finishWorkflowIntent(db, replacement!, null), 1)
              }),
            )
            yield* db.withTransaction(
              Effect.gen(function* () {
                yield* db.executeRows(
                  sql`SELECT id FROM outbox_events WHERE id = ${firstId} FOR UPDATE`,
                )
                yield* Deferred.succeed(locked, undefined)
                yield* Fiber.join(contender)
              }),
            )
          }),
        () =>
          db
            .use((d) => d.delete(outboxEvents).where(eq(outboxEvents.taskName, name)))
            .pipe(Effect.orDie),
      )
    }).pipe(Effect.provide(DbService.layerPostgres(pgUrl!))),
  )
})
