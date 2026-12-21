import { createHmac } from 'node:crypto'

import { NonRetryableError, RetryAfterError } from '@hatchet-dev/typescript-sdk/v1'
import { eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createHttpApp } from '#http/app'
import { createAppRouters } from '#router'
import { appError } from '#shared/errors'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { authLayerStub, createHatchetStub } from '#testing/stubs/index'
import { outboxEvents, webhookEvents } from '@verluma/db/schema'
import { HealthRegistry, WideEventSink, type WideEventPayload } from '@verluma/runtime'

import { AuthService } from './auth.layer.ts'
import { parseEnv } from './env.ts'
import {
  HatchetService,
  classifyTaskFailure,
  defineEffectTask,
  executeEffectTaskStep,
} from './hatchet.layer.ts'
import { createOutboxDispatchTask } from './outbox.ts'
import {
  WEBHOOK_PROCESS_TASK,
  WEBHOOK_PROCESS_TASK_DESC,
  WEBHOOK_RECONCILE_TASK,
  WebhookService,
  createHmacWebhookAdapter,
  createWebhookHatchetTasks,
  type StoredWebhookEvent,
} from './webhook.layer.ts'

describe('Hatchet v1 Effect 任务包装与 Webhook 幂等收单/兜底补漏闭环', () => {
  let harness: PgliteTestHarness

  const env = parseEnv({
    NODE_ENV: 'test',
    APP_ROLE: 'all',
    APP_PORT: '3000',
    APP_HOST: '127.0.0.1',
    APP_TRUST_PROXY: 'loopback',
    APP_PUBLIC_URL: 'http://localhost:3000',
    ADMIN_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgres://verluma_app:dev@localhost:5432/verluma',
    DATABASE_MIGRATE_URL: 'postgres://postgres:dev@localhost:5432/verluma',
    REDIS_URL: 'redis://localhost:6379/0',
    BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:3000',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'verluma-private',
    S3_ACCESS_KEY_ID: 'minioadmin',
    S3_SECRET_ACCESS_KEY: 'minioadmin',
    S3_FORCE_PATH_STYLE: 'true',
    CAPTCHA_PROVIDER: 'stub',
    HATCHET_PROVIDER: 'stub',
    HATCHET_CLIENT_TOKEN: '',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    OTEL_SERVICE_NAME: 'verluma-api',
    LOG_LEVEL: 'info',
  })

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  beforeEach(async () => {
    await harness.truncateAllTables()
  })

  afterAll(async () => {
    await harness.close()
  })

  it('defineEffectTask：按 Step 输出 WideEvent、精准分类重试语义并响应 AbortSignal 中断 Fiber', async () => {
    const emittedEvents: WideEventPayload[] = []
    const wideEventSink = WideEventSink.of({
      emit: (event) =>
        Effect.sync(() => {
          emittedEvents.push(event)
        }),
    })
    const emptyRuntime = ManagedRuntime.make(Layer.empty)

    try {
      // 1. 失败重试分类校验
      expect(classifyTaskFailure(appError('VALIDATION_ERROR'))).toBeInstanceOf(NonRetryableError)
      expect(classifyTaskFailure(appError('NOT_FOUND', { resource: '订单' }))).toBeInstanceOf(
        NonRetryableError,
      )
      expect(
        classifyTaskFailure(appError('RATE_LIMITED', { retryAfterSeconds: 30 })),
      ).toBeInstanceOf(RetryAfterError)

      expect(
        classifyTaskFailure(
          appError('RATE_LIMITED', { retryAfterSeconds: 30 }, { retryable: false }),
        ),
      ).toBeInstanceOf(NonRetryableError)

      const retryableErr = classifyTaskFailure(
        appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '订单' }),
      )
      expect(retryableErr).toBeInstanceOf(Error)
      expect(retryableErr).not.toBeInstanceOf(NonRetryableError)

      // 2. 成功任务吐出完整 job 宽事件
      const okTask = defineEffectTask<{ readonly value: number }, { readonly doubled: number }>({
        name: 'demo.double',
        inputSchema: z.strictObject({ value: z.number() }),
        run: (input) => Effect.succeed({ doubled: input.value * 2 }),
      })
      const okResult = await executeEffectTaskStep({
        task: okTask,
        input: { value: 21 },
        ctx: {
          runId: 'run-1',
          taskName: 'demo.double',
          attempt: 1,
          traceId: 'trace-job-ok',
          signal: new AbortController().signal,
        },
        runtime: emptyRuntime,
        wideEventSink,
      })
      expect(okResult).toEqual({ doubled: 42 })
      expect(emittedEvents.at(-1)).toMatchObject({
        kind: 'job',
        jobName: 'demo.double',
        traceId: 'trace-job-ok',
        fields: { runId: 'run-1', attempt: 1 },
        statusCode: 200,
      })

      // 未知字段名也可能包含源文件内容，禁止把 Zod 原始消息发给调度器或宽事件。
      await expect(
        executeEffectTaskStep({
          task: okTask,
          input: { value: 21, 'private-row-marker': 'source-marker' },
          ctx: {
            runId: 'bad-input',
            taskName: okTask.name,
            attempt: 1,
            traceId: 'trace-bad-input',
            signal: new AbortController().signal,
          },
          runtime: emptyRuntime,
          wideEventSink,
        }),
      ).rejects.toBeInstanceOf(NonRetryableError)
      expect(emittedEvents.at(-1)).toMatchObject({ errorCode: 'VALIDATION_ERROR' })
      expect(JSON.stringify(emittedEvents.at(-1))).not.toMatch(/private-row-marker|source-marker/u)

      // 3. 确定性业务错误抛出 NonRetryableError 并写入宽事件错误字段
      const badTask = defineEffectTask({
        name: 'demo.fail-non-retryable',
        inputSchema: z.record(z.string(), z.json()),
        run: () => appError('NOT_FOUND', { resource: '导出任务' }),
      })
      await expect(
        executeEffectTaskStep({
          task: badTask,
          input: {},
          ctx: {
            runId: 'run-2',
            taskName: 'demo.fail-non-retryable',
            attempt: 2,
            traceId: 'trace-job-404',
            signal: new AbortController().signal,
          },
          runtime: emptyRuntime,
          wideEventSink,
        }),
      ).rejects.toBeInstanceOf(NonRetryableError)
      expect(emittedEvents.at(-1)).toMatchObject({
        kind: 'job',
        jobName: 'demo.fail-non-retryable',
        fields: { runId: 'run-2', attempt: 2 },
        stepName: 'attempt-2',
        errorCode: 'NOT_FOUND',
      })

      // 4. AbortSignal 实时中断运行中的 Effect Fiber
      let interrupted = false
      const slowTask = defineEffectTask({
        name: 'demo.cancellable',
        inputSchema: z.record(z.string(), z.json()),
        run: () =>
          Effect.sleep('30 seconds').pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true
              }),
            ),
            Effect.as({ done: true }),
          ),
      })
      const abortController = new AbortController()
      const promise = executeEffectTaskStep({
        task: slowTask,
        input: {},
        ctx: {
          runId: 'run-3',
          taskName: 'demo.cancellable',
          attempt: 1,
          traceId: 'trace-job-abort',
          signal: abortController.signal,
        },
        runtime: emptyRuntime,
        wideEventSink,
      })
      setTimeout(() => abortController.abort(), 30)
      await expect(promise).rejects.toThrow('已被取消或超时中断')
      expect(interrupted).toBe(true)
    } finally {
      await emptyRuntime.dispose()
    }
  })

  it('Webhook Raw Body 验签防刷表、渠道合规应答、去重与 reconcile(SKIP LOCKED)兜底', async () => {
    const primarySecret = 'primary-provider-signing-secret'
    const secondarySecret = 'secondary-provider-signing-secret'
    const processedEvents: StoredWebhookEvent[] = []
    const emittedEvents: WideEventPayload[] = []

    const wideEventSink = WideEventSink.of({
      emit: (event) =>
        Effect.sync(() => {
          emittedEvents.push(event)
        }),
    })

    const stubHatchet = createHatchetStub()
    const webhookLayer = WebhookService.layer({
      adapters: [
        createHmacWebhookAdapter({
          provider: 'provider-a',
          signingSecret: primarySecret,
          signatureHeader: 'x-provider-a-signature',
          timestampHeader: 'x-provider-a-timestamp',
          acceptedReply: { status: 204, body: '' },
        }),
        createHmacWebhookAdapter({
          provider: 'provider-b',
          signingSecret: secondarySecret,
          signatureHeader: 'x-provider-b-signature',
          acceptedReply: { status: 200, contentType: 'text/plain', body: 'success' },
        }),
      ],
      onProcess: (event) =>
        Effect.sync(() => {
          processedEvents.push(event)
        }),
    }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, stubHatchet.layer)))

    const appLayer = Layer.mergeAll(harness.dbLayer, stubHatchet.layer, webhookLayer)
    const runtime = ManagedRuntime.make(appLayer)
    const pgliteDb = drizzle({ client: harness.pg })

    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const auth = await Effect.runPromise(Effect.provide(AuthService, authLayerStub()))
    const webhookSvc = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* WebhookService
      }),
    )
    const hatchetSvc = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* HatchetService
      }),
    )

    const app = await createHttpApp({
      env,
      health,
      wideEventSink,
      auth,
      effectRuntime: runtime,
      routers: createAppRouters(),
      onWebhook: (params) => runtime.runPromise(webhookSvc.handleIncoming(params)),
    })

    try {
      // 通过 Worker 入口执行回调消费和 outbox 补投。
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* hatchetSvc.startWorker({
              workerName: 'test-webhook-worker',
              tasks: [
                ...createWebhookHatchetTasks(),
                createOutboxDispatchTask([WEBHOOK_PROCESS_TASK_DESC]),
              ],
              runtime,
              wideEventSink,
            })

            // 1. provider-a（带时间戳头）：错误签名必须直接 401 且 0 行入库（防刷表）
            const nowMs = yield* Clock.currentTimeMillis
            const providerATimestamp = String(Math.floor(nowMs / 1_000))
            const providerAPayload = JSON.stringify({
              id: 'evt-a-001',
              event_type: 'example.created',
              resource: { account: 'account-10001' },
            })
            const badProviderARes = yield* Effect.promise(() =>
              app.inject({
                method: 'POST',
                url: '/webhooks/provider-a',
                headers: {
                  'content-type': 'application/json',
                  'x-provider-a-timestamp': providerATimestamp,
                  'x-provider-a-signature': 'forged-signature',
                },
                payload: providerAPayload,
              }),
            )
            expect(badProviderARes.statusCode).toBe(401)
            const countAfterForged = yield* Effect.promise(() =>
              pgliteDb.select().from(webhookEvents),
            )
            expect(countAfterForged).toHaveLength(0)

            // 2. provider-a：正确签名返回 204 空体，幂等落库并即时派发 Hatchet；重复投递仍 204 且不重复入队
            const providerASig = createHmac('sha256', primarySecret)
              .update(`${providerATimestamp}\n${providerAPayload}`, 'utf8')
              .digest('hex')
            const okProviderARes = yield* Effect.promise(() =>
              app.inject({
                method: 'POST',
                url: '/webhooks/provider-a',
                headers: {
                  'content-type': 'application/json',
                  'x-provider-a-timestamp': providerATimestamp,
                  'x-provider-a-signature': providerASig,
                },
                payload: providerAPayload,
              }),
            )
            expect(okProviderARes.statusCode).toBe(204)
            expect(okProviderARes.body).toBe('')
            expect(stubHatchet.controller.enqueued).toHaveLength(1)
            expect(stubHatchet.controller.enqueued[0]?.taskName).toBe(WEBHOOK_PROCESS_TASK)

            const dupProviderARes = yield* Effect.promise(() =>
              app.inject({
                method: 'POST',
                url: '/webhooks/provider-a',
                headers: {
                  'content-type': 'application/json',
                  'x-provider-a-timestamp': providerATimestamp,
                  'x-provider-a-signature': providerASig,
                },
                payload: providerAPayload,
              }),
            )
            expect(dupProviderARes.statusCode).toBe(204)
            expect(stubHatchet.controller.enqueued).toHaveLength(1)

            // 执行 Hatchet 任务消费 provider-a 事件，二次重放必须 skipped 且业务处理器只触发 1 次
            const providerAJob = stubHatchet.controller.enqueued[0]!
            const firstRun = yield* Effect.promise(() =>
              stubHatchet.controller.executeRegisteredTask(providerAJob.taskName, {
                webhookEventId: providerAJob.input.webhookEventId,
                provider: 'provider-a',
              }),
            )
            expect(firstRun).toEqual({ outcome: 'processed' })
            expect(processedEvents).toHaveLength(1)

            const [providerARow] = yield* Effect.promise(() =>
              pgliteDb.select().from(webhookEvents).where(eq(webhookEvents.eventId, 'evt-a-001')),
            )
            expect(providerARow?.status).toBe('processed')
            expect(providerARow?.processedAt).not.toBeNull()

            const secondRun = yield* Effect.promise(() =>
              stubHatchet.controller.executeRegisteredTask(
                providerAJob.taskName,
                providerAJob.input,
              ),
            )
            expect(secondRun).toEqual({ outcome: 'skipped' })
            expect(processedEvents).toHaveLength(1)

            // 3. provider-b（纯报文验签）：模拟即时 runNoWait 故障，仍合规返回 200 text/plain success，随后由持久化意图补投
            stubHatchet.controller.failNextEnqueue('模拟 Hatchet 短暂不可用')
            const providerBPayload = JSON.stringify({
              event_id: 'evt-b-001',
              merchant_account: 'account-20002',
              status: 'succeeded',
            })
            const providerBSig = createHmac('sha256', secondarySecret)
              .update(providerBPayload, 'utf8')
              .digest('hex')

            const okProviderBRes = yield* Effect.promise(() =>
              app.inject({
                method: 'POST',
                url: '/webhooks/provider-b',
                headers: {
                  'content-type': 'application/json',
                  'x-provider-b-signature': providerBSig,
                },
                payload: providerBPayload,
              }),
            )
            expect(okProviderBRes.statusCode).toBe(200)
            expect(okProviderBRes.headers['content-type']).toContain('text/plain')
            expect(okProviderBRes.body).toBe('success')
            // 即时入队失败，队列仍只有前面那 1 条 provider-a 任务
            expect(stubHatchet.controller.enqueued).toHaveLength(1)

            // 即使业务巡检认为事件已滞留，它也不能绕过 outbox 的失败退避。
            const reconcileRes = yield* webhookSvc.reconcileStaleEvents({ staleAfterMs: 0 })
            expect(reconcileRes.requeued).toBe(0)
            const [pending] = yield* Effect.promise(() =>
              pgliteDb.select().from(outboxEvents).where(isNull(outboxEvents.deliveredAt)),
            )
            expect(pending).toMatchObject({ attempts: 1, taskName: WEBHOOK_PROCESS_TASK })
            expect(pending!.lastError).toContain('Hatchet 投递失败')
            const makeDue = () =>
              Effect.promise(() =>
                pgliteDb
                  .update(outboxEvents)
                  .set({ nextAttemptAt: sql`now()` })
                  .where(eq(outboxEvents.id, pending!.id)),
              )
            const runDispatch = () =>
              Effect.promise(() =>
                stubHatchet.controller.executeRegisteredTask('system.outbox.dispatch', {}),
              )
            yield* makeDue()
            stubHatchet.controller.failNextEnqueue()
            expect(yield* runDispatch()).toEqual({ delivered: 0 })
            expect(emittedEvents.at(-1)?.fields).toMatchObject({
              outboxPending: 1,
              outboxOldestAgeMs: expect.any(Number),
              outboxLastFailure: expect.stringContaining(WEBHOOK_PROCESS_TASK),
            })
            yield* makeDue()
            expect(yield* runDispatch()).toEqual({ delivered: 1 })
            expect(emittedEvents.at(-1)?.fields).toMatchObject({
              outboxPending: 0,
              outboxOldestAgeMs: 0,
            })
            expect(stubHatchet.controller.enqueued[1]?.input['outboxEventId']).toBe(pending!.id)
            expect(stubHatchet.controller.enqueued).toHaveLength(2)

            // 也验证通过 Hatchet 任务入口执行 reconcile 正常落宽事件
            const cronRes = yield* Effect.promise(() =>
              stubHatchet.controller.executeRegisteredTask(WEBHOOK_RECONCILE_TASK, {}),
            )
            expect(cronRes).toMatchObject({ requeued: expect.any(Number) })

            // 消费补投递的 provider-b 事件并断言状态跃迁为 processed
            const providerBJob = stubHatchet.controller.enqueued[1]!
            const providerBRun = yield* Effect.promise(() =>
              stubHatchet.controller.executeRegisteredTask(
                providerBJob.taskName,
                providerBJob.input,
              ),
            )
            expect(providerBRun).toEqual({ outcome: 'processed' })
            expect(processedEvents).toHaveLength(2)

            const [providerBRow] = yield* Effect.promise(() =>
              pgliteDb.select().from(webhookEvents).where(eq(webhookEvents.eventId, 'evt-b-001')),
            )
            expect(providerBRow?.status).toBe('processed')
            expect(providerBRow?.processedAt).not.toBeNull()
            expect(emittedEvents.some((e) => e.kind === 'job')).toBe(true)
          }),
        ),
      )
    } finally {
      await app.close()
      await runtime.dispose()
    }
  })

  it('已注册渠道缺少业务处理器时拒绝虚假成功：返回 503 且绝不落库或入队', async () => {
    const signingSecret = 'provider-without-handler-secret'
    const stubHatchet = createHatchetStub()
    const webhookLayer = WebhookService.layer({
      adapters: [
        createHmacWebhookAdapter({
          provider: 'provider-without-handler',
          signingSecret,
          signatureHeader: 'x-provider-without-handler-signature',
        }),
      ],
    }).pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, stubHatchet.layer)))
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(harness.dbLayer, stubHatchet.layer, webhookLayer),
    )
    const pgliteDb = drizzle({ client: harness.pg })
    try {
      const payload = JSON.stringify({ id: 'evt-no-handler-001' })
      const signature = createHmac('sha256', signingSecret).update(payload, 'utf8').digest('hex')
      const reply = await runtime.runPromise(
        Effect.gen(function* () {
          const webhook = yield* WebhookService
          return yield* webhook.handleIncoming({
            provider: 'provider-without-handler',
            rawBody: Buffer.from(payload, 'utf8'),
            headers: { 'x-provider-without-handler-signature': signature },
            traceId: 'trace-no-handler',
          })
        }),
      )

      expect(reply.status).toBe(503)
      expect(JSON.parse(reply.body)).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        traceId: 'trace-no-handler',
      })
      expect(await pgliteDb.select().from(webhookEvents)).toHaveLength(0)
      expect(stubHatchet.controller.enqueued).toHaveLength(0)
    } finally {
      await runtime.dispose()
    }
  })
})
