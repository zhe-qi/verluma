import { assert, describe, it } from '@effect/vitest'
import { NonRetryableError } from '@hatchet-dev/typescript-sdk/v1'
import { eq } from 'drizzle-orm'
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Logger } from 'effect'
import { Spy, TestClock } from 'effect/testing'
import { afterAll, beforeAll } from 'vitest'

import { appError } from '#shared/errors'
import { WEBHOOK_PROCESSING_TIMEOUT_ERROR } from '#shared/webhook-rules'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub, hatchetLayerStub } from '#testing/stubs/index'
import { idempotencyKeys, outboxEvents, webhookEvents } from '@verluma/db/schema'

import { DbService } from './db.layer.ts'
import {
  WEBHOOK_PROCESS_TASK,
  WEBHOOK_PROCESS_TASK_DESC,
  cleanupExpiredWebhookEvents,
  createWebhookHatchetTasks,
  WebhookService,
  type StoredWebhookEvent,
} from './webhook.layer.ts'

describe('infra/webhook.layer（processing_started_at 防误回收与终态严格 CAS 围栏回归）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  it.effect('业务处理首次失败后补投递，下一次成功且重复消费不再执行业务处理', () => {
    const hatchet = createHatchetStub()
    const onProcess = Spy.effect((event: StoredWebhookEvent) =>
      event.attempts === 1
        ? Effect.fail(new Error('上游响应：private-response-body'))
        : Effect.void,
    )
    const layer = WebhookService.layer({ onProcess }).pipe(
      Layer.provide(Layer.mergeAll(harness.dbLayer, hatchet.layer)),
    )

    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      const [created] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values({
            provider: 'provider-a',
            merchantAccount: 'm',
            eventId: 'retry-after-business-failure',
            payload: {},
            receivedAt: now,
          })
          .returning({ id: webhookEvents.id }),
      )
      assert.isDefined(created)

      const first = yield* Effect.exit(webhook.processEvent(created!.id))
      assert.isTrue(Exit.isFailure(first))
      const [failed] = yield* db.use((d) =>
        d.select().from(webhookEvents).where(eq(webhookEvents.id, created!.id)),
      )
      assert.isDefined(failed)
      assert.strictEqual(failed.status, 'failed')
      assert.strictEqual(failed.attempts, 1)
      assert.isTrue(failed.failureRetryable)
      assert.strictEqual(failed.lastError, 'Webhook 业务处理失败，请查看服务端日志')
      assert.isNull(failed.processedAt)

      const dispatch = yield* webhook.reconcileStaleEvents({ staleAfterMs: 0 })
      assert.deepStrictEqual(dispatch.eventIds, [created!.id])
      assert.strictEqual(hatchet.controller.enqueued.length, 1)
      const queued = hatchet.controller.enqueued[0]
      assert.isDefined(queued)
      assert.strictEqual(queued.taskName, WEBHOOK_PROCESS_TASK)
      const payload = WEBHOOK_PROCESS_TASK_DESC.inputSchema.parse(queued.input)
      assert.strictEqual(payload.webhookEventId, created!.id)
      assert.strictEqual(payload.provider, 'provider-a')
      assert.isFalse(
        WEBHOOK_PROCESS_TASK_DESC.inputSchema.safeParse({ ...payload, outboxEventId: undefined })
          .success,
      )
      assert.isFalse(
        WEBHOOK_PROCESS_TASK_DESC.inputSchema.safeParse({ ...payload, maxAttempts: undefined })
          .success,
      )
      assert.strictEqual((yield* webhook.reconcileStaleEvents({ staleAfterMs: 0 })).requeued, 0)
      assert.deepStrictEqual(hatchet.controller.enqueued, [queued])

      assert.deepStrictEqual(
        yield* webhook.processEvent(payload.webhookEventId, payload.replay, payload.maxAttempts),
        { outcome: 'processed' },
      )
      const [processed] = yield* db.use((d) =>
        d.select().from(webhookEvents).where(eq(webhookEvents.id, created!.id)),
      )
      assert.isDefined(processed)
      assert.strictEqual(processed.status, 'processed')
      assert.strictEqual(processed.attempts, 2)
      assert.isNotNull(processed.processedAt)
      assert.isNull(processed.lastError)
      assert.isFalse(processed.failureRetryable)
      assert.deepStrictEqual(yield* webhook.processEvent(created!.id), { outcome: 'skipped' })
      assert.deepStrictEqual(
        Spy.runs(onProcess).map(({ args: [event], exit }) => [event.attempts, exit?._tag]),
        [
          [1, 'Failure'],
          [2, 'Success'],
        ],
      )
    }).pipe(
      Effect.provide(layer),
      Effect.provide(harness.dbLayer),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect('显式禁重试的失败不会被定时巡检、手工巡检或重复任务重新消费', () => {
    const hatchet = createHatchetStub()
    const failure = appError('INTERNAL_SERVER_ERROR', undefined, { retryable: false })
    const onProcess = Spy.effect(() => Effect.fail(failure))
    const layer = WebhookService.layer({ onProcess }).pipe(
      Layer.provide([harness.dbLayer, hatchet.layer]),
    )
    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      const [event] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values({
            provider: 'provider-a',
            merchantAccount: 'm',
            eventId: 'permanent',
            payload: {},
            receivedAt: now.subtract({ hours: 31 * 24 }),
          })
          .returning(),
      )
      assert.isDefined(event)
      assert.strictEqual(yield* Effect.flip(webhook.processEvent(event.id)), failure)
      for (const trigger of ['scheduled', 'manual'] as const) {
        const result = yield* webhook.reconcileStaleEvents({ trigger, maxAttempts: 20 })
        assert.deepEqual(result.eventIds, [])
      }
      assert.isEmpty(hatchet.controller.enqueued)
      assert.deepEqual(yield* webhook.processEvent(event.id), { outcome: 'skipped' })
      assert.deepEqual(
        Spy.runs(onProcess).map(({ exit }) => exit?._tag),
        ['Failure'],
      )
      assert.strictEqual(yield* cleanupExpiredWebhookEvents(now, 10), 1)
    }).pipe(
      Effect.provide([layer, harness.dbLayer]),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect('永久失败仅凭有效令牌重放，领取后崩溃可回收，旧令牌不能再次消费', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const started = yield* Deferred.make<void>()
      const layer = WebhookService.layer({
        onProcess: ({ attempts }) => {
          if (attempts === 1) {
            return Effect.fail(new NonRetryableError('不可重试'))
          }
          if (attempts === 2) {
            return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          }
          return Effect.void
        },
      }).pipe(Layer.provide([harness.dbLayer, createHatchetStub().layer]))
      yield* Effect.gen(function* () {
        const webhook = yield* WebhookService
        const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
        const [row] = yield* db.use((d) =>
          d
            .insert(webhookEvents)
            .values({
              provider: 'provider-a',
              merchantAccount: 'm',
              eventId: 'replay-crash',
              payload: {},
              receivedAt: now.subtract({ hours: 31 * 24 }),
            })
            .returning(),
        )
        assert.isDefined(row)
        const read = () =>
          db.use((d) => d.select().from(webhookEvents).where(eq(webhookEvents.id, row.id)))
        yield* Effect.flip(webhook.processEvent(row.id))
        assert.isFalse((yield* read())[0]?.failureRetryable)
        const replay = yield* webhook.replayEvent(row.id)
        yield* TestClock.adjust(31_000)
        assert.strictEqual(yield* cleanupExpiredWebhookEvents(now.add({ minutes: 1 }), 10), 0)
        assert.strictEqual((yield* webhook.reconcileStaleEvents()).requeued, 0)
        assert.deepEqual(yield* webhook.processEvent(row.id), { outcome: 'skipped' })
        const token = { reservedAt: replay.replayedAt, attempts: 1 }
        const worker = yield* Effect.forkChild(webhook.processEvent(row.id, token))
        yield* Deferred.await(started)
        assert.isFalse((yield* read())[0]?.failureRetryable)
        yield* TestClock.adjust(6 * 60_000)
        assert.deepEqual((yield* webhook.reconcileStaleEvents()).eventIds, [row.id])
        yield* Fiber.interrupt(worker)
        assert.isTrue((yield* read())[0]?.failureRetryable)
        assert.deepEqual(yield* webhook.processEvent(row.id, token), { outcome: 'skipped' })
        assert.deepEqual(yield* webhook.processEvent(row.id), { outcome: 'processed' })
      }).pipe(Effect.provide(layer))
    }).pipe(
      Effect.provide(harness.dbLayer),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    ),
  )

  it.effect('只有明确标记可重试且未耗尽次数的失败才补投，错误文案不参与判断', () => {
    const layer = WebhookService.layer({ onProcess: () => Effect.interrupt }).pipe(
      Layer.provide([harness.dbLayer, createHatchetStub().layer]),
    )
    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      const base = {
        provider: 'legacy',
        merchantAccount: 'm',
        payload: {},
        receivedAt: now,
        status: 'failed' as const,
        attempts: 1,
      }
      const [interrupted, transient, permanent] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values([
            { ...base, eventId: 'interrupted', status: 'received', attempts: 0 },
            {
              ...base,
              eventId: 'transient',
              failureRetryable: true,
              lastError: WEBHOOK_PROCESSING_TIMEOUT_ERROR,
            },
            { ...base, eventId: 'permanent', lastError: '临时错误' },
            { ...base, eventId: 'exhausted', attempts: 5, failureRetryable: true },
          ])
          .returning(),
      )
      assert.isDefined(interrupted)
      assert.isDefined(transient)
      assert.isDefined(permanent)
      assert.isFalse(permanent.failureRetryable)
      assert.deepEqual(yield* webhook.processEvent(permanent.id), { outcome: 'skipped' })
      const exit = yield* Effect.exit(webhook.processEvent(interrupted.id))
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      const [row] = yield* db.use((d) =>
        d.select().from(webhookEvents).where(eq(webhookEvents.id, interrupted.id)),
      )
      assert.isTrue(row?.failureRetryable)
      assert.sameMembers(
        [...(yield* webhook.reconcileStaleEvents({ staleAfterMs: 0 })).eventIds],
        [interrupted.id, transient.id],
      )
    }).pipe(
      Effect.provide([layer, harness.dbLayer]),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect('只持久化业务错误码与安全摘要，服务端日志保留完整诊断', () => {
    const sensitive = 'SELECT private_column，响应体包含 private-response-body'
    const failure = appError('INTERNAL_SERVER_ERROR', undefined, {
      message: sensitive,
      cause: new Error(sensitive),
    })
    const warnings: unknown[] = []
    const logger = Logger.make(({ message, logLevel }) => {
      if (logLevel === 'Warn') {
        warnings.push(message)
      }
    })
    const layer = WebhookService.layer({ onProcess: () => Effect.fail(failure) }).pipe(
      Layer.provide(Layer.mergeAll(harness.dbLayer, hatchetLayerStub())),
    )
    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const [event] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values({
            provider: 'sensitive-error',
            merchantAccount: 'm',
            eventId: 'failure',
            payload: {},
          })
          .returning({ id: webhookEvents.id }),
      )
      assert.isDefined(event)
      assert.strictEqual(yield* Effect.flip(webhook.processEvent(event.id)), failure)
      const [row] = yield* db.use((d) =>
        d.select().from(webhookEvents).where(eq(webhookEvents.id, event.id)),
      )
      assert.strictEqual(row?.status, 'failed')
      assert.strictEqual(row?.lastError, '[INTERNAL_SERVER_ERROR] 业务处理失败')
      assert.include(JSON.stringify(warnings), sensitive)
    }).pipe(
      Effect.provide(Layer.mergeAll(layer, harness.dbLayer, Logger.layer([logger]))),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect('副作用提交后终态回写失败，巡检用同一事件 ID 重投且去重窗口内保留终态', () => {
    const provider = 'terminal-write-failure'
    const hatchet = createHatchetStub()
    const onProcess = Spy.effect((event: StoredWebhookEvent) =>
      Effect.gen(function* () {
        const db = yield* DbService
        const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
        // 模拟业务方按上游稳定三元组 (provider, merchantAccount, eventId) 持久去重，提交后重投也只能写入一份副作用。
        yield* db.use((d) =>
          d
            .insert(idempotencyKeys)
            .values({
              scope: provider,
              key: `${event.merchantAccount}:${event.eventId}`,
              requestHash: event.eventId,
              status: 'succeeded',
              expiresAt: now.add({ hours: 60 * 24 }),
            })
            .onConflictDoNothing({ target: [idempotencyKeys.scope, idempotencyKeys.key] }),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
    )
    const layer = WebhookService.layer({
      adapters: [
        {
          provider,
          verifyAndParse: () => ({
            ok: true,
            event: { merchantAccount: 'm', eventId: 'persistent-dedup', payload: {} },
          }),
          acceptedReply: () => ({ status: 204, body: '' }),
        },
      ],
      onProcess,
    }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, hatchet.layer)))

    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const request = {
        provider,
        rawBody: Buffer.alloc(0),
        headers: {},
        traceId: 'terminal-failure',
      }
      assert.strictEqual((yield* webhook.handleIncoming(request)).status, 204)
      const [event] = yield* db.use((d) => d.select().from(webhookEvents))
      assert.isDefined(event)
      const currentRow = () =>
        db.use((d) => d.select().from(webhookEvents).where(eq(webhookEvents.id, event.id)))
      yield* Effect.promise(() =>
        harness.pg.exec(`
        ALTER TABLE webhook_events ADD CONSTRAINT test_terminal_write_failure
          CHECK (status <> 'processed')
      `),
      )
      const error = yield* Effect.flip(webhook.processEvent(event.id)).pipe(
        Effect.ensuring(
          Effect.promise(() =>
            harness.pg.exec(
              'ALTER TABLE webhook_events DROP CONSTRAINT test_terminal_write_failure',
            ),
          ),
        ),
      )
      assert.propertyVal(error, 'code', 'INTERNAL_SERVER_ERROR')
      assert.strictEqual((yield* currentRow())[0]?.status, 'processing')
      assert.lengthOf(yield* db.use((d) => d.select().from(idempotencyKeys)), 1)
      assert.strictEqual((yield* webhook.reconcileStaleEvents()).requeued, 0)

      yield* TestClock.adjust(5 * 60 * 1_000)
      assert.deepStrictEqual((yield* webhook.reconcileStaleEvents()).eventIds, [event.id])
      const queued = WEBHOOK_PROCESS_TASK_DESC.inputSchema.parse(
        hatchet.controller.enqueued.at(-1)?.input,
      )
      assert.deepStrictEqual(
        yield* webhook.processEvent(queued.webhookEventId, queued.replay, queued.maxAttempts),
        { outcome: 'processed' },
      )
      assert.lengthOf(yield* db.use((d) => d.select().from(idempotencyKeys)), 1)

      const boundary = event.receivedAt.add({ hours: 30 * 24 })
      assert.strictEqual(yield* cleanupExpiredWebhookEvents(boundary, 10), 0)
      assert.strictEqual((yield* currentRow())[0]?.status, 'processed')
      assert.strictEqual((yield* webhook.handleIncoming(request)).status, 204)
      assert.lengthOf(hatchet.controller.enqueued, 2)
      assert.deepStrictEqual(yield* webhook.processEvent(event.id), { outcome: 'skipped' })
      assert.deepStrictEqual(
        Spy.runs(onProcess).map(({ args: [event], exit }) => [event.attempts, exit?._tag]),
        [
          [1, 'Success'],
          [2, 'Success'],
        ],
      )
      assert.strictEqual(yield* cleanupExpiredWebhookEvents(boundary.add({ seconds: 1 }), 10), 1)
      assert.isEmpty(yield* currentRow())
      // 30 天清理删除事件载荷后，上游再次重放同一业务三元组仍应被持久墓碑表拦截，不产生新事件也不触发二次副作用
      assert.strictEqual((yield* webhook.handleIncoming(request)).status, 204)
      assert.isEmpty(yield* db.use((d) => d.select().from(webhookEvents)))
      assert.lengthOf(hatchet.controller.enqueued, 2)
      assert.lengthOf(yield* db.use((d) => d.select().from(idempotencyKeys)), 1)
    }).pipe(
      Effect.provide(Layer.merge(layer, harness.dbLayer)),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect('缺少业务处理器时跳过定时巡检，并明确拒绝收单和手工操作', () => {
    const hatchet = createHatchetStub()
    const layer = WebhookService.layer({
      adapters: [
        {
          provider: '未配置处理器',
          verifyAndParse: () => ({
            ok: true,
            event: { merchantAccount: 'm', eventId: 'incoming', payload: {} },
          }),
          acceptedReply: () => ({ status: 204, body: '' }),
        },
      ],
    }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, hatchet.layer)))

    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const reply = yield* webhook.handleIncoming({
        provider: '未配置处理器',
        rawBody: Buffer.from('{}'),
        headers: {},
        traceId: 'missing-processor',
      })
      assert.strictEqual(reply.status, 503)
      const rows = yield* db.use((d) => d.select().from(webhookEvents))
      assert.isEmpty(rows)
      assert.isEmpty(hatchet.controller.enqueued)

      const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      const [row] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values({
            provider: '未配置处理器',
            merchantAccount: 'm',
            eventId: 'existing',
            payload: {},
            receivedAt: now,
          })
          .returning(),
      )
      assert.isDefined(row)
      yield* TestClock.adjust(30_000)
      const [, reconcileTask] = createWebhookHatchetTasks()
      assert.deepStrictEqual(
        yield* reconcileTask.execute(
          {},
          {
            runId: 'reconcile-disabled',
            taskName: reconcileTask.name,
            attempt: 1,
            traceId: 'missing-processor',
            signal: new AbortController().signal,
          },
        ),
        { requeued: 0, eventIds: [] },
      )
      const reconcileError = yield* Effect.flip(webhook.reconcileStaleEvents())
      assert.propertyVal(reconcileError, 'code', 'UNPROCESSABLE_ENTITY')
      assert.include(reconcileError.message, 'Webhook 处理未启用')
      const replayError = yield* Effect.flip(webhook.replayEvent(row!.id))
      assert.propertyVal(replayError, 'code', 'UNPROCESSABLE_ENTITY')
      assert.include(replayError.message, 'Webhook 处理未启用')
      assert.isEmpty(hatchet.controller.enqueued)
      assert.deepStrictEqual(
        yield* db.use((d) => d.select().from(webhookEvents).where(eq(webhookEvents.id, row!.id))),
        [row],
      )

      const failed = yield* Effect.exit(webhook.processEvent(row!.id))
      assert.isTrue(Exit.isFailure(failed))
      const [updated] = yield* db.use((d) =>
        d.select().from(webhookEvents).where(eq(webhookEvents.id, row!.id)),
      )
      assert.strictEqual(updated?.status, 'failed')
      assert.strictEqual(updated?.lastError, '[INTERNAL_SERVER_ERROR] 业务处理失败')
    }).pipe(
      Effect.provide(layer),
      Effect.provide(harness.dbLayer),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect('按处理开始时间回收已耗尽次数的超时任务，自动投递停止且可单独手工重放', () => {
    const hatchet = createHatchetStub()
    const layer = WebhookService.layer({ onProcess: () => Effect.void }).pipe(
      Layer.provide(Layer.mergeAll(harness.dbLayer, hatchet.layer)),
    )
    return Effect.gen(function* () {
      const db = yield* DbService
      const webhook = yield* WebhookService
      const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
      const [first, second] = yield* db.use((d) =>
        d
          .insert(webhookEvents)
          .values([
            {
              provider: 'provider-a',
              merchantAccount: 'm',
              eventId: 'last-attempt',
              processingStartedAt: now,
              payload: {},
              receivedAt: now.subtract({ hours: 31 * 24 }),
              status: 'processing',
              attempts: 5,
            },
            {
              provider: 'provider-a',
              merchantAccount: 'm',
              eventId: 'over-limit',
              payload: {},
              receivedAt: now,
              processingStartedAt: now,
              status: 'processing',
              attempts: 6,
            },
          ])
          .returning(),
      )
      assert.isDefined(first)
      assert.isDefined(second)
      yield* TestClock.adjust(6 * 60 * 1000)

      assert.strictEqual((yield* webhook.reconcileStaleEvents()).requeued, 0)
      const rows = yield* db.use((d) => d.select().from(webhookEvents))
      assert.strictEqual(rows.length, 2)
      for (const row of rows) {
        assert.strictEqual(row.status, 'failed')
        assert.isNull(row.processingStartedAt)
        assert.include(row.lastError, '达到自动重试上限')
        assert.isFalse(row.failureRetryable)
      }
      assert.deepStrictEqual(yield* webhook.processEvent(first!.id), { outcome: 'skipped' })
      assert.strictEqual((yield* webhook.reconcileStaleEvents({ maxAttempts: 20 })).requeued, 0)
      assert.isEmpty(hatchet.controller.enqueued)

      const replay = yield* webhook.replayEvent(first!.id.toUpperCase())
      const intents = yield* db.use((d) =>
        d
          .select({ key: outboxEvents.dedupeKey })
          .from(outboxEvents)
          .where(eq(outboxEvents.subjectId, first!.id)),
      )
      assert.deepEqual(intents, [{ key: first!.id }])
      assert.strictEqual(replay.previousStatus, 'failed')
      assert.strictEqual(replay.status, 'failed')
      const blocked = yield* Effect.exit(webhook.replayEvent(first!.id))
      if (Exit.isFailure(blocked)) {
        assert.propertyVal(Cause.squash(blocked.cause), 'code', 'STATE_TRANSITION_CONFLICT')
      } else {
        assert.fail('并发或重复重放应被租约拒绝')
      }
      assert.strictEqual(hatchet.controller.enqueued.length, 1)
      // 已接单但未消费时，即使保留期与派发租约均已到期，仍须保留原始载荷。
      assert.strictEqual(yield* cleanupExpiredWebhookEvents(now.add({ hours: 1 }), 10), 0)
      // 超出自动重试上限后，只有本次预约的时间与次数同时匹配才能消费。
      const receipt = { reservedAt: replay.replayedAt, attempts: 5 }
      for (const stale of [
        { ...receipt, attempts: 4 },
        { ...receipt, reservedAt: now.toString() },
      ]) {
        assert.deepStrictEqual(yield* webhook.processEvent(first!.id, stale), {
          outcome: 'skipped',
        })
      }
      assert.deepStrictEqual(yield* webhook.processEvent(first!.id, receipt), {
        outcome: 'processed',
      })
      assert.deepStrictEqual(yield* webhook.processEvent(first!.id, receipt), {
        outcome: 'skipped',
      })
      assert.strictEqual(
        (yield* Effect.flip(webhook.replayEvent(first!.id))).code,
        'STATE_TRANSITION_CONFLICT',
      )
    }).pipe(
      Effect.provide(layer),
      Effect.provide(harness.dbLayer),
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
    )
  })

  it.effect(
    '入库超 5 分钟但刚抢占进入 processing 的重试任务不被 reconcile 误回收，超时后才回收',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const started = yield* Deferred.make<StoredWebhookEvent>()
        const release = yield* Deferred.make<void>()

        const stubHatchet = createHatchetStub()
        const webhookLayer = WebhookService.layer({
          onProcess: (event) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, event)
              yield* Deferred.await(release)
            }),
        }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, stubHatchet.layer)))

        yield* Effect.gen(function* () {
          const webhook = yield* WebhookService
          const receivedAtMs = yield* Clock.currentTimeMillis
          const receivedAt = Temporal.Instant.fromEpochMilliseconds(receivedAtMs)

          // 预置一条 6 分钟前入库且上次失败待重试的事件
          const [inserted] = yield* db.use((d) =>
            d
              .insert(webhookEvents)
              .values({
                provider: 'provider-a',
                merchantAccount: 'mch-001',
                eventId: 'evt-retry-fresh-claim',
                failureRetryable: true,
                payload: { orderId: 'o-1' },
                status: 'failed',
                attempts: 1,
                receivedAt,
              })
              .returning({ id: webhookEvents.id }),
          )
          const eventRowId = inserted!.id

          // 推进时钟 6 分钟：此时距 received_at 已超 5 分钟
          yield* TestClock.adjust(6 * 60 * 1_000)

          // Worker 刚刚抢占开始重试消费，processing_started_at 记为当前时间
          const workerFiber = yield* Effect.forkChild(webhook.processEvent(eventRowId))
          const claimed = yield* Deferred.await(started)
          assert.strictEqual(claimed.attempts, 2)

          // 消费进行了 30 秒时触发巡检：虽然 received_at 已超 6 分钟，但 processing_started_at 仅 30 秒，严禁误回收
          yield* TestClock.adjust(30 * 1_000)
          const earlyReconcile = yield* webhook.reconcileStaleEvents({ staleAfterMs: 30_000 })
          assert.strictEqual(earlyReconcile.requeued, 0)

          const [rowMidFlight] = yield* db.use((d) =>
            d.select().from(webhookEvents).where(eq(webhookEvents.id, eventRowId)),
          )
          assert.strictEqual(rowMidFlight?.status, 'processing')
          assert.strictEqual(rowMidFlight?.attempts, 2)
          assert.isNotNull(rowMidFlight?.processingStartedAt)

          // 再推进 5 分钟使 processing_started_at 超过 5 分钟僵尸阈值 -> 此时应被准确回收并复位为 failed
          yield* TestClock.adjust(5 * 60 * 1_000)
          const lateReconcile = yield* webhook.reconcileStaleEvents({ staleAfterMs: 30_000 })
          assert.strictEqual(lateReconcile.requeued, 1)
          assert.deepStrictEqual(lateReconcile.eventIds, [eventRowId])

          const [rowReclaimed] = yield* db.use((d) =>
            d.select().from(webhookEvents).where(eq(webhookEvents.id, eventRowId)),
          )
          assert.strictEqual(rowReclaimed?.status, 'failed')
          assert.isNotNull(rowReclaimed?.processingStartedAt)
          const secondReconcile = yield* webhook.reconcileStaleEvents({ staleAfterMs: 0 })
          assert.strictEqual(secondReconcile.requeued, 0)
          const replay = yield* Effect.exit(webhook.replayEvent(eventRowId))
          assert.isTrue(Exit.isFailure(replay))

          // 放行已失去执行权的旧 worker：其 processed 回写必须被 CAS 拒绝并返回 skipped，不得覆写已回收记录
          yield* Deferred.succeed(release, undefined)
          const staleOutcome = yield* Fiber.join(workerFiber)
          assert.deepStrictEqual(staleOutcome, { outcome: 'skipped' })

          const [rowAfterStale] = yield* db.use((d) =>
            d.select().from(webhookEvents).where(eq(webhookEvents.id, eventRowId)),
          )
          assert.strictEqual(rowAfterStale?.status, 'failed')
          assert.isNull(rowAfterStale?.processedAt)
        }).pipe(
          Effect.provide(webhookLayer),
          Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect(
    '已被回收并由新 worker 递增 attempts 抢占后，旧 worker 回写 processed 与 failed 均被 CAS 拒绝',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const stubHatchet = createHatchetStub()

        // 场景 1：旧 worker 成功返回时，新 worker（attempts=2）正在处理中，旧 worker 不得把记录写成 processed
        const w1Started = yield* Deferred.make<void>()
        const w1Release = yield* Deferred.make<void>()
        const w2Started = yield* Deferred.make<void>()
        const w2Release = yield* Deferred.make<void>()

        const successRaceLayer = WebhookService.layer({
          onProcess: (event) =>
            Effect.gen(function* () {
              if (event.attempts === 1) {
                yield* Deferred.succeed(w1Started, undefined)
                yield* Deferred.await(w1Release)
                return
              }
              yield* Deferred.succeed(w2Started, undefined)
              yield* Deferred.await(w2Release)
            }),
        }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, stubHatchet.layer)))

        yield* Effect.gen(function* () {
          const webhook = yield* WebhookService
          const nowMs = yield* Clock.currentTimeMillis
          const [inserted] = yield* db.use((d) =>
            d
              .insert(webhookEvents)
              .values({
                provider: 'provider-a',
                merchantAccount: 'mch-002',
                eventId: 'evt-cas-processed',
                payload: { step: 'success-race' },
                status: 'received',
                attempts: 0,
                receivedAt: Temporal.Instant.fromEpochMilliseconds(nowMs),
              })
              .returning({ id: webhookEvents.id }),
          )
          const eventId = inserted!.id

          const fiber1 = yield* Effect.forkChild(webhook.processEvent(eventId))
          yield* Deferred.await(w1Started)

          // 超过 5 分钟后巡检回收，新 worker 抢占（attempts 递增为 2）
          yield* TestClock.adjust(6 * 60 * 1_000)
          const reclaimed = yield* webhook.reconcileStaleEvents({ staleAfterMs: 30_000 })
          assert.strictEqual(reclaimed.requeued, 1)

          const fiber2 = yield* Effect.forkChild(webhook.processEvent(eventId))
          yield* Deferred.await(w2Started)

          // 放行旧 worker（attempts=1）成功返回 -> CAS 拒绝，返回 skipped，新 worker 的 processing 状态完好无损
          yield* Deferred.succeed(w1Release, undefined)
          const oldRes = yield* Fiber.join(fiber1)
          assert.deepStrictEqual(oldRes, { outcome: 'skipped' })

          const [midRow] = yield* db.use((d) =>
            d.select().from(webhookEvents).where(eq(webhookEvents.id, eventId)),
          )
          assert.strictEqual(midRow?.status, 'processing')
          assert.strictEqual(midRow?.attempts, 2)
          assert.isNull(midRow?.processedAt)

          // 放行新 worker（attempts=2）正常完成 -> CAS 命中并落为 processed
          yield* Deferred.succeed(w2Release, undefined)
          const newRes = yield* Fiber.join(fiber2)
          assert.deepStrictEqual(newRes, { outcome: 'processed' })

          const [finalRow] = yield* db.use((d) =>
            d.select().from(webhookEvents).where(eq(webhookEvents.id, eventId)),
          )
          assert.strictEqual(finalRow?.status, 'processed')
          assert.strictEqual(finalRow?.attempts, 2)
          assert.isNotNull(finalRow?.processedAt)
        }).pipe(
          Effect.provide(successRaceLayer),
          Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
        )

        // 场景 2：旧 worker 失败返回时，新 worker（attempts=2）正在处理中，旧 worker 不得把记录覆写为 failed / lastError
        const f1Started = yield* Deferred.make<void>()
        const f1Release = yield* Deferred.make<void>()
        const f2Started = yield* Deferred.make<void>()
        const f2Release = yield* Deferred.make<void>()

        const failureRaceLayer = WebhookService.layer({
          onProcess: (event) =>
            Effect.gen(function* () {
              if (event.attempts === 1) {
                yield* Deferred.succeed(f1Started, undefined)
                yield* Deferred.await(f1Release)
                return yield* Effect.fail(new Error('stale-worker-failure'))
              }
              yield* Deferred.succeed(f2Started, undefined)
              yield* Deferred.await(f2Release)
            }),
        }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, stubHatchet.layer)))

        yield* Effect.gen(function* () {
          const webhook = yield* WebhookService
          const nowMs = yield* Clock.currentTimeMillis
          const [inserted] = yield* db.use((d) =>
            d
              .insert(webhookEvents)
              .values({
                provider: 'provider-a',
                merchantAccount: 'mch-003',
                eventId: 'evt-cas-failed',
                payload: { step: 'failure-race' },
                status: 'received',
                attempts: 0,
                receivedAt: Temporal.Instant.fromEpochMilliseconds(nowMs),
              })
              .returning({ id: webhookEvents.id }),
          )
          const eventId = inserted!.id

          const fiber1 = yield* Effect.forkChild(webhook.processEvent(eventId))
          yield* Deferred.await(f1Started)

          yield* TestClock.adjust(6 * 60 * 1_000)
          const reclaimed = yield* webhook.reconcileStaleEvents({ staleAfterMs: 30_000 })
          assert.strictEqual(reclaimed.requeued, 1)

          const fiber2 = yield* Effect.forkChild(webhook.processEvent(eventId))
          yield* Deferred.await(f2Started)

          // 放行旧 worker（attempts=1）抛出失败 -> 错误照常传播，但 DB 状态仍由新 worker 持有，严禁被覆写为 failed
          yield* Deferred.succeed(f1Release, undefined)
          const oldExit = yield* Fiber.await(fiber1)
          assert.isTrue(Exit.isFailure(oldExit))

          const [midRow] = yield* db.use((d) =>
            d.select().from(webhookEvents).where(eq(webhookEvents.id, eventId)),
          )
          assert.strictEqual(midRow?.status, 'processing')
          assert.strictEqual(midRow?.attempts, 2)
          assert.isNull(midRow?.lastError)

          // 新 worker 顺利完成
          yield* Deferred.succeed(f2Release, undefined)
          const newRes = yield* Fiber.join(fiber2)
          assert.deepStrictEqual(newRes, { outcome: 'processed' })
        }).pipe(
          Effect.provide(failureRaceLayer),
          Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
  )
})
