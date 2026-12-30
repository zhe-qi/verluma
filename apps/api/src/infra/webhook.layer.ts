import { and, eq, sql } from 'drizzle-orm'
import { Cause, Clock, Context, Effect, Exit, Layer } from 'effect'
import { z } from 'zod'

import { currentInstant } from '#shared/current-instant'
import { appError, isAppErrorLike, type AppError } from '#shared/errors'
import { buildHttpErrorResponse, type HttpErrorInput } from '#shared/http-error-response'
import { noPendingWorkflowIntent } from '#shared/outbox-sql'
import {
  WEBHOOK_PROCESSING_ERROR,
  WEBHOOK_PROCESSING_RETRY_ERROR,
  WEBHOOK_PROCESSING_TIMEOUT_ERROR,
  WEBHOOK_REPLAY_ALLOWED_STATUSES,
} from '#shared/webhook-rules'
import { webhookEventDedups, webhookEvents, type WebhookEventStatus } from '@verluma/db/schema'
import { CurrentWideEvent } from '@verluma/runtime'

import { DbService } from './db.layer.ts'
import {
  HatchetService,
  defineEffectTask,
  defineTaskDescriptor,
  isRetryableTaskFailure,
} from './hatchet.layer.ts'
import { makeOutboxWakeup, recordWorkflowIntents } from './outbox.ts'
import {
  type WebhookHttpReply,
  type WebhookInbound,
  type WebhookProviderAdapter,
} from './webhook-adapters.ts'

export {
  createStandardWebhookAdapter,
  type StandardWebhookAdapterOptions,
  type VerifiedWebhookEvent,
  type WebhookHttpReply,
  type WebhookInbound,
  type WebhookProviderAdapter,
} from './webhook-adapters.ts'

/** Webhook 事件生命周期状态（从 PG 枚举派生），集中管理防止 SQL 与 Drizzle 写入处散落字符串漂移 */
const WEBHOOK_EVENT_STATUS = {
  received: 'received',
  processing: 'processing',
  processed: 'processed',
  failed: 'failed',
} as const satisfies Record<WebhookEventStatus, WebhookEventStatus>

const DEFAULT_MAX_ATTEMPTS = 5
const DISPATCH_LEASE_MS = 30_000
const WEBHOOK_RETENTION_HOURS = 30 * 24
const PROCESSING_DISABLED_REASON = 'Webhook 处理未启用，请先在 API 和 Worker 配置业务处理器'
const REPLAY_SOURCE_SQL = sql.join(
  WEBHOOK_REPLAY_ALLOWED_STATUSES.map((status) => sql`${status}::webhook_event_status`),
  sql`, `,
)

export const WEBHOOK_PROCESS_TASK = 'webhook.process-event'
export const WEBHOOK_RECONCILE_TASK = 'webhook.reconcile'

/** 消费单条 Webhook 事件的任务描述符：锁定任务名与载荷结构，供派发侧 `runNoWait` 强类型校验 */
export const WEBHOOK_PROCESS_TASK_DESC = defineTaskDescriptor(
  WEBHOOK_PROCESS_TASK,
  z.object({
    webhookEventId: z.uuid(),
    outboxEventId: z.uuid(),
    provider: z.string().min(1).max(64),
    maxAttempts: z.int().min(1).max(20),
    replay: z.object({ reservedAt: z.iso.datetime(), attempts: z.int().nonnegative() }).optional(),
  }),
)
/** 兜底巡检任务描述符：巡检仅依赖时间窗参数，输入载荷保持为空对象即可 */
export const WEBHOOK_RECONCILE_TASK_DESC = defineTaskDescriptor(
  WEBHOOK_RECONCILE_TASK,
  z.record(z.string(), z.json()),
)

export interface StoredWebhookEvent {
  readonly id: string
  readonly provider: string
  readonly merchantAccount: string
  readonly eventId: string
  readonly payload: Record<string, unknown>
  readonly attempts: number
}

/** 巡检可能重投已提交副作用的事件，处理器须用稳定的事件 ID 持久去重。 */
export type WebhookEventProcessor = (
  event: StoredWebhookEvent,
) => Effect.Effect<void, AppError | Error>

function sanitizeWebhookErrorMessage(error: unknown): string {
  return isAppErrorLike(error) ? `[${error.code}] 业务处理失败` : WEBHOOK_PROCESSING_ERROR
}

// 首次收单直接领取，失败后只看结构化分类和次数上限。错误摘要仅用于展示。
const canAutoRetrySql = (maxAttempts: number) =>
  sql`attempts < ${maxAttempts} AND (status = 'received' OR (status = 'failed' AND failure_retryable))`

/** 每批仅删除超过去重窗口且不再参与自动补投的终态事件。 */
export const cleanupExpiredWebhookEvents = Effect.fnUntraced(function* (
  now: Temporal.Instant,
  batchLimit: number,
) {
  const db = yield* DbService
  const cutoff = now.subtract({ hours: WEBHOOK_RETENTION_HOURS }).toString()
  const deleted = yield* db.executeRows<{ id: string }>(sql`
    WITH victims AS (
      SELECT id
      FROM webhook_events
      WHERE received_at < ${cutoff}::timestamptz
        AND (
          status = 'processed' OR (
            status = 'failed'
            AND NOT (${canAutoRetrySql(DEFAULT_MAX_ATTEMPTS)})
            -- 手工重放保留的令牌一直有效到 Worker 领取；租约过期只允许重新派发。
            AND processing_started_at IS NULL
          )
        )
      ORDER BY received_at, id
      LIMIT ${batchLimit}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM webhook_events USING victims
    WHERE webhook_events.id = victims.id
    RETURNING webhook_events.id
  `)
  return deleted.length
})

function webhookErrorReply(error: HttpErrorInput, traceId: string): WebhookHttpReply {
  const { status, body } = buildHttpErrorResponse(error, traceId)
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

export interface WebhookServiceShape {
  readonly processingEnabled: boolean
  /**
   * 入口收单：先验签，再同事务登记去重键、事件和投递意图，最后返回渠道合规应答。
   */
  readonly handleIncoming: (params: WebhookInbound) => Effect.Effect<WebhookHttpReply, AppError>

  /**
   * 消费单条 `webhook_events` 记录：
   * 通过条件原子 `UPDATE ... WHERE id = $1 AND status IN ('received', 'failed') RETURNING *` 抢占执行权，
   * 避免并发重复消费。
   */
  readonly processEvent: (
    webhookEventId: string,
    replay?: { readonly reservedAt: string; readonly attempts: number },
    maxAttempts?: number,
  ) => Effect.Effect<{ readonly outcome: 'processed' | 'skipped' }, AppError | Error>

  readonly replayEvent: (id: string) => Effect.Effect<
    {
      readonly id: string
      readonly provider: string
      readonly eventId: string
      readonly previousStatus: WebhookEventStatus
      readonly status: WebhookEventStatus
      readonly replayedAt: string
    },
    AppError
  >

  /**
   * 兜底补漏巡检。未装配业务处理器时，定时调用跳过，手工调用返回配置提示。
   * 使用 `FOR UPDATE SKIP LOCKED` 捞取超时滞留（`received`）或可重试失败（`failed`）事件并重新 `runNoWait`。
   */
  readonly reconcileStaleEvents: (options?: {
    readonly trigger?: 'scheduled' | 'manual'
    readonly limit?: number
    readonly staleAfterMs?: number
    readonly processingTimeoutMs?: number
    readonly maxAttempts?: number
    readonly traceId?: string
  }) => Effect.Effect<{ readonly requeued: number; readonly eventIds: readonly string[] }, AppError>
}

/**
 * Webhook 幂等收单与兜底补偿服务（对接 Fastify Raw Body 作用域与 Hatchet v1 异步消费）。
 */
export class WebhookService extends Context.Service<WebhookService, WebhookServiceShape>()(
  '@verluma/api/WebhookService',
) {
  static layer(options?: {
    readonly adapters?: readonly WebhookProviderAdapter[]
    readonly onProcess?: WebhookEventProcessor
  }) {
    const adapterMap = new Map<string, WebhookProviderAdapter>()
    for (const adapter of options?.adapters ?? []) {
      if (adapterMap.has(adapter.provider)) {
        throw new Error('Webhook 渠道标识重复，请按协议分别配置')
      }
      adapterMap.set(adapter.provider, adapter)
    }
    const processor: WebhookEventProcessor =
      options?.onProcess ??
      (() => appError('INTERNAL_SERVER_ERROR', undefined, { message: '未配置 Webhook 业务处理器' }))

    return Layer.effect(
      WebhookService,
      Effect.gen(function* () {
        const db = yield* DbService
        const hatchet = yield* HatchetService
        const wakeup =
          adapterMap.size && options?.onProcess && hatchet.outboxDeliveryEnabled
            ? yield* makeOutboxWakeup(db, hatchet, WEBHOOK_PROCESS_TASK_DESC)
            : undefined

        const handleIncoming: WebhookServiceShape['handleIncoming'] = (params) =>
          Effect.gen(function* () {
            const adapter = adapterMap.get(params.provider)
            if (!adapter) {
              return webhookErrorReply(
                { code: 'NOT_FOUND', message: `未注册的回调渠道：${params.provider}` },
                params.traceId,
              )
            }

            if (!options?.onProcess) {
              return webhookErrorReply({ code: 'SERVICE_UNAVAILABLE' }, params.traceId)
            }

            const nowMs = yield* Clock.currentTimeMillis
            const nowInstant = Temporal.Instant.fromEpochMilliseconds(nowMs)

            // 红线：先验签与时间窗校验再落表，失败直接拒掉绝不入库防刷表
            const verified = adapter.verifyAndParse({
              rawBody: params.rawBody,
              headers: params.headers,
              nowMs,
            })
            if (!verified.ok) {
              return verified.reply
            }

            // 先原子登记持久去重墓碑，再落事件表：即使 30 天后清理过期事件载荷，上游三元组重放仍被拦截
            yield* db.withTransaction(
              Effect.gen(function* () {
                const dedupInserted = yield* db.use((d) =>
                  d
                    .insert(webhookEventDedups)
                    .values({
                      provider: params.provider,
                      merchantAccount: verified.event.merchantAccount,
                      eventId: verified.event.eventId,
                      receivedAt: nowInstant,
                    })
                    .onConflictDoNothing({
                      target: [
                        webhookEventDedups.provider,
                        webhookEventDedups.merchantAccount,
                        webhookEventDedups.eventId,
                      ],
                    })
                    .returning({ eventId: webhookEventDedups.eventId }),
                )
                if (dedupInserted.length === 0) {
                  return undefined
                }
                const inserted = yield* db.use((d) =>
                  d
                    .insert(webhookEvents)
                    .values({
                      provider: params.provider,
                      merchantAccount: verified.event.merchantAccount,
                      eventId: verified.event.eventId,
                      payload: verified.event.payload,
                      status: WEBHOOK_EVENT_STATUS.received,
                      attempts: 0,
                      receivedAt: nowInstant,
                    })
                    .onConflictDoNothing({
                      target: [
                        webhookEvents.provider,
                        webhookEvents.merchantAccount,
                        webhookEvents.eventId,
                      ],
                    })
                    .returning({ id: webhookEvents.id }),
                )
                const [created] = inserted
                if (created) {
                  yield* recordWorkflowIntents(
                    db,
                    hatchet,
                    WEBHOOK_PROCESS_TASK_DESC,
                    [
                      {
                        subjectId: created.id,
                        dedupeKey: created.id,
                        input: {
                          webhookEventId: created.id,
                          provider: params.provider,
                          maxAttempts: DEFAULT_MAX_ATTEMPTS,
                        },
                      },
                    ],
                    params.traceId,
                    wakeup,
                  )
                }
              }),
            )

            return adapter.acceptedReply()
          })

        const processEvent: WebhookServiceShape['processEvent'] = (
          webhookEventId,
          replay,
          maxAttempts = DEFAULT_MAX_ATTEMPTS,
        ) =>
          // 抢占与终态回写放在同一个不可中断区，业务处理本身仍可中断。
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const claimedAtMs = yield* Clock.currentTimeMillis
              const claimedAtIso = Temporal.Instant.fromEpochMilliseconds(claimedAtMs).toString()

              // 条件原子 SQL 抢占执行权并记录 processing_started_at，防止并发双消费与巡检误判刚抢占的重试任务
              const claimedRows = yield* db.executeRows<{
                readonly id: string
                readonly provider: string
                readonly merchant_account: string
                readonly event_id: string
                readonly payload: Record<string, unknown>
                readonly attempts: number
              }>(
                sql`UPDATE webhook_events
                    SET status = ${WEBHOOK_EVENT_STATUS.processing}::webhook_event_status,
                        attempts = attempts + 1,
                        processing_started_at = ${claimedAtIso}::timestamptz,
                        last_error = NULL,
                        failure_retryable = FALSE
                    WHERE id = ${webhookEventId}::uuid
                      AND status IN (${REPLAY_SOURCE_SQL})
                      AND (
                        ${
                          replay === undefined
                            ? canAutoRetrySql(maxAttempts)
                            : sql`(
                          attempts = ${replay.attempts}
                          AND processing_started_at = ${replay.reservedAt}::timestamptz
                        )`
                        }
                      )
                    RETURNING id, provider, merchant_account, event_id, payload, attempts`,
              )

              const row = claimedRows[0]
              if (!row) {
                return { outcome: 'skipped' as const }
              }

              const event: StoredWebhookEvent = {
                id: row.id,
                provider: row.provider,
                merchantAccount: row.merchant_account,
                eventId: row.event_id,
                payload: row.payload,
                attempts: row.attempts,
              }

              const casFence = and(
                eq(webhookEvents.id, event.id),
                eq(webhookEvents.status, WEBHOOK_EVENT_STATUS.processing),
                eq(webhookEvents.attempts, event.attempts),
              )

              // 严格 CAS 围栏防止旧 Worker 覆写被回收后的新尝试。
              const processExit = yield* Effect.exit(
                restore(Effect.suspend(() => processor(event))),
              )
              if (Exit.isSuccess(processExit)) {
                const finishedAt = yield* currentInstant
                const updated = yield* db.use((d) =>
                  d
                    .update(webhookEvents)
                    .set({
                      status: WEBHOOK_EVENT_STATUS.processed,
                      lastError: null,
                      processingStartedAt: null,
                      processedAt: finishedAt,
                    })
                    .where(casFence)
                    .returning({ id: webhookEvents.id }),
                )
                if (updated.length === 0) {
                  const wideEvent = yield* CurrentWideEvent
                  wideEvent?.addField('webhookTerminalWriteSkipped', true)
                  yield* Effect.logWarning(
                    `Webhook 完成终态回写被 CAS 拒绝（记录已被回收或状态已变更，id=${event.id}, provider=${event.provider}, attempts=${event.attempts}）`,
                  )
                  return { outcome: 'skipped' as const }
                }
                return { outcome: 'processed' as const }
              }

              const failure = Cause.squash(processExit.cause)
              const failedUpdateExit = yield* db
                .use((d) =>
                  d
                    .update(webhookEvents)
                    .set({
                      status: WEBHOOK_EVENT_STATUS.failed,
                      processingStartedAt: null,
                      lastError: sanitizeWebhookErrorMessage(failure),
                      failureRetryable:
                        Cause.hasInterruptsOnly(processExit.cause) ||
                        isRetryableTaskFailure(failure),
                    })
                    .where(casFence)
                    .returning({ id: webhookEvents.id }),
                )
                .pipe(Effect.exit)
              if (Exit.isFailure(failedUpdateExit)) {
                yield* Effect.logWarning(
                  `Webhook 失败终态回写异常（id=${event.id}, provider=${event.provider}, attempts=${event.attempts}）：${Cause.pretty(failedUpdateExit.cause)}`,
                )
              } else if (failedUpdateExit.value.length === 0) {
                const wideEvent = yield* CurrentWideEvent
                wideEvent?.addField('webhookTerminalWriteSkipped', true)
                yield* Effect.logWarning(
                  `Webhook 失败终态回写被 CAS 拒绝（记录已被回收或状态已变更，id=${event.id}, provider=${event.provider}, attempts=${event.attempts}）`,
                )
              }

              yield* Effect.logWarning('Webhook 业务处理失败', {
                eventId: event.id,
                provider: event.provider,
                attempts: event.attempts,
                cause: Cause.pretty(processExit.cause),
              })
              return yield* Effect.failCause(processExit.cause)
            }),
          )

        // 未消费事件借用 processing_started_at 持有短派发租约；租约到期后允许再次补投。
        // processing 状态下同一字段表示 Worker 实际开始时间，按独立的执行超时阈值回收。
        const reserveEvents = Effect.fnUntraced(function* (request: {
          readonly id?: string
          readonly limit: number
          readonly nowIso: string
          readonly leaseCutoffIso: string
          readonly processingCutoffIso?: string
          readonly eligible: ReturnType<typeof sql>
          readonly maxAttempts: number
        }) {
          return yield* db.executeRows<{
            readonly id: string
            readonly provider: string
            readonly event_id: string
            readonly previous_status: WebhookEventStatus
            readonly attempts: number
            readonly dispatch: boolean
          }>(
            sql`WITH picked AS (
                  SELECT id, status, attempts
                  FROM webhook_events
                  WHERE (
                    (status IN (${REPLAY_SOURCE_SQL})
                      AND (processing_started_at IS NULL OR processing_started_at <= ${request.leaseCutoffIso}::timestamptz)
                      AND (${request.eligible}))
                    OR ${
                      request.processingCutoffIso !== undefined
                        ? sql`(
                      status = 'processing' AND processing_started_at <= ${request.processingCutoffIso}::timestamptz
                    )`
                        : sql`FALSE`
                    }
                  )
                  AND ${noPendingWorkflowIntent(sql`webhook_events.id`, [WEBHOOK_PROCESS_TASK])}
                  AND ${request.id === undefined ? sql`TRUE` : sql`id = ${request.id}::uuid`}
                  ORDER BY (status = 'processing') DESC, received_at ASC, id ASC
                  LIMIT ${request.limit}
                  FOR UPDATE SKIP LOCKED
                )
                UPDATE webhook_events AS w
                SET status = CASE WHEN picked.status = 'processing' THEN 'failed'::webhook_event_status ELSE w.status END,
                    processing_started_at = CASE
                      WHEN picked.status = 'processing' AND picked.attempts >= ${request.maxAttempts} THEN NULL
                      ELSE ${request.nowIso}::timestamptz
                    END,
                    failure_retryable = CASE
                      WHEN picked.status = 'processing' THEN picked.attempts < ${request.maxAttempts}
                      ELSE w.failure_retryable
                    END,
                    last_error = CASE
                      WHEN picked.status = 'processing' AND picked.attempts >= ${request.maxAttempts} THEN ${WEBHOOK_PROCESSING_TIMEOUT_ERROR}
                      WHEN picked.status = 'processing' THEN ${WEBHOOK_PROCESSING_RETRY_ERROR}
                      ELSE w.last_error
                    END
                FROM picked
                WHERE w.id = picked.id
                RETURNING w.id, w.provider, w.event_id, picked.status AS previous_status, picked.attempts,
                  (picked.status != 'processing' OR picked.attempts < ${request.maxAttempts}) AS dispatch`,
          )
        })

        const replayEvent: WebhookServiceShape['replayEvent'] = (id) => {
          if (!options?.onProcess) {
            return appError('UNPROCESSABLE_ENTITY', { reason: PROCESSING_DISABLED_REASON })
          }
          return db.withTransaction(
            Effect.gen(function* () {
              const nowMs = yield* Clock.currentTimeMillis
              const nowIso = Temporal.Instant.fromEpochMilliseconds(nowMs).toString()
              const [reserved] = yield* reserveEvents({
                id,
                limit: 1,
                nowIso,
                leaseCutoffIso: Temporal.Instant.fromEpochMilliseconds(
                  nowMs - DISPATCH_LEASE_MS,
                ).toString(),
                eligible: sql`TRUE`,
                maxAttempts: DEFAULT_MAX_ATTEMPTS,
              })
              if (!reserved) {
                const [current] = yield* db.use((d) =>
                  d
                    .select({ status: webhookEvents.status })
                    .from(webhookEvents)
                    .where(eq(webhookEvents.id, id)),
                )
                if (!current) {
                  return yield* appError('NOT_FOUND', { resource: 'Webhook 事件' })
                }
                return yield* appError('STATE_TRANSITION_CONFLICT', {
                  resource: 'Webhook 事件',
                  from: current.status,
                  to: 'processing',
                })
              }
              yield* recordWorkflowIntents(db, hatchet, WEBHOOK_PROCESS_TASK_DESC, [
                {
                  subjectId: reserved.id,
                  dedupeKey: reserved.id,
                  input: {
                    webhookEventId: reserved.id,
                    provider: reserved.provider,
                    maxAttempts: DEFAULT_MAX_ATTEMPTS,
                    replay: { reservedAt: nowIso, attempts: reserved.attempts },
                  },
                },
              ])
              return {
                id,
                provider: reserved.provider,
                eventId: reserved.event_id,
                previousStatus: reserved.previous_status,
                status: reserved.previous_status,
                replayedAt: nowIso,
              }
            }),
          )
        }

        const reconcileStaleEvents: WebhookServiceShape['reconcileStaleEvents'] = (
          reconcileOptions,
        ) =>
          Effect.gen(function* () {
            if (!options?.onProcess) {
              if (reconcileOptions?.trigger === 'scheduled') {
                const wide = yield* CurrentWideEvent
                wide?.addField('jobIdle', true)
                return { requeued: 0, eventIds: [] }
              }
              return yield* appError('UNPROCESSABLE_ENTITY', {
                reason: PROCESSING_DISABLED_REASON,
              })
            }

            const limit = reconcileOptions?.limit ?? 50
            const staleAfterMs = reconcileOptions?.staleAfterMs ?? 30_000
            const maxAttempts = reconcileOptions?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
            const processingTimeoutMs = reconcileOptions?.processingTimeoutMs ?? 5 * 60 * 1_000
            const nowMs = yield* Clock.currentTimeMillis
            const nowIso = Temporal.Instant.fromEpochMilliseconds(nowMs).toString()
            const cutoffIso = Temporal.Instant.fromEpochMilliseconds(
              nowMs - staleAfterMs,
            ).toString()
            const processingCutoffIso = Temporal.Instant.fromEpochMilliseconds(
              nowMs - processingTimeoutMs,
            ).toString()

            const dispatchedIds = yield* db.withTransaction(
              Effect.gen(function* () {
                const candidates = yield* reserveEvents({
                  limit,
                  nowIso,
                  leaseCutoffIso: Temporal.Instant.fromEpochMilliseconds(
                    nowMs - DISPATCH_LEASE_MS,
                  ).toString(),
                  eligible: sql`received_at <= ${cutoffIso}::timestamptz AND ${canAutoRetrySql(maxAttempts)}`,
                  processingCutoffIso,
                  maxAttempts,
                })

                if (!candidates.length && reconcileOptions?.trigger === 'scheduled') {
                  const wide = yield* CurrentWideEvent
                  wide?.addField('jobIdle', true)
                }
                return yield* recordWorkflowIntents(
                  db,
                  hatchet,
                  WEBHOOK_PROCESS_TASK_DESC,
                  candidates
                    .filter((item) => item.dispatch)
                    .map((item) => ({
                      subjectId: item.id,
                      dedupeKey: item.id,
                      input: { webhookEventId: item.id, provider: item.provider, maxAttempts },
                    })),
                  reconcileOptions?.traceId,
                )
              }),
            )

            return {
              requeued: dispatchedIds.length,
              eventIds: dispatchedIds,
            }
          })

        return WebhookService.of({
          processingEnabled: options?.onProcess !== undefined,
          handleIncoming,
          processEvent,
          replayEvent,
          reconcileStaleEvents,
        })
      }),
    )
  }
}

/**
 * 构造 Webhook 域标准 Hatchet v1 任务集：
 * - `webhook.process-event`：异步消费单条验签落库事件；
 * - `webhook.reconcile`：每分钟巡检滞留事件（`FOR UPDATE SKIP LOCKED`）兜底补漏。
 */
export function createWebhookHatchetTasks() {
  const processWebhookTask = defineEffectTask<
    z.infer<typeof WEBHOOK_PROCESS_TASK_DESC.inputSchema>,
    { readonly outcome: 'processed' | 'skipped' },
    AppError | Error,
    WebhookService
  >({
    ...WEBHOOK_PROCESS_TASK_DESC,
    outbox: true,
    description: '异步幂等消费已验签落库的第三方 Webhook 事件',
    retries: 5,
    executionTimeout: '60s',
    run: (input) =>
      Effect.gen(function* () {
        const webhook = yield* WebhookService
        return yield* webhook.processEvent(input.webhookEventId, input.replay, input.maxAttempts)
      }),
  })

  const reconcileWebhookTask = defineEffectTask({
    ...WEBHOOK_RECONCILE_TASK_DESC,
    description: '每分钟通过 FOR UPDATE SKIP LOCKED 捞取滞留 Webhook 事件并补投递',
    retries: 1,
    executionTimeout: '60s',
    onCrons: ['* * * * *'],
    run: (_input, ctx) =>
      Effect.gen(function* () {
        const webhook = yield* WebhookService
        return yield* webhook.reconcileStaleEvents({
          trigger: 'scheduled',
          traceId: ctx.traceId,
        })
      }),
  })

  return [processWebhookTask, reconcileWebhookTask] as const
}
