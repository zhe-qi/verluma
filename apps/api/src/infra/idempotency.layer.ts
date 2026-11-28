import { createHash, randomUUID } from 'node:crypto'

import { and, eq, isNull, lte, sql } from 'drizzle-orm'
import { Cause, Clock, Context, Effect, Exit, Layer } from 'effect'
import { configure } from 'safe-stable-stringify'

import { appError, type AppError } from '#shared/errors'
import { CurrentRequestContext } from '#shared/request-context'
import { idempotencyKeys, type IdempotencyStatus } from '@verluma/db/schema'
import { CurrentWideEvent } from '@verluma/runtime'

import { DbService } from './db.layer.ts'

/** 幂等键三态（从 PG 枚举派生），集中管理避免读写处散落状态字符串 */
const IDEMPOTENCY_STATUS = {
  in_flight: 'in_flight',
  succeeded: 'succeeded',
  failed: 'failed',
} as const satisfies Record<IdempotencyStatus, IdempotencyStatus>

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000
/** in_flight 短租约（2 分钟），避免进程崩溃导致客户端同一幂等键被锁死 24 小时 */
const IN_FLIGHT_LEASE_MS = 120 * 1_000

interface IdempotentResponse<TBody = unknown> {
  readonly status: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body: TBody
}

interface IdempotencyExecutionInput {
  /** 隔离维度（推荐 `${userId}:${route}`；若当前请求存在登录用户且未含用户前缀，服务层将自动绑定 userId 隔离） */
  readonly scope: string
  /** 客户端传入的 `Idempotency-Key` */
  readonly key: string
  /** 规范化后的请求体载荷，用于计算 SHA-256 指纹 */
  readonly payload: unknown
  readonly ttlMs?: number
}

interface IdempotencyOutcome<TBody> {
  readonly replayed: boolean
  readonly response: IdempotentResponse<TBody>
}

export interface IdempotencyServiceShape {
  /**
   * 写操作三态幂等执行器（`in_flight | succeeded | failed`）：
   * 1. 通过 `pg_try_advisory_xact_lock(hashtextextended(scope || ':' || key, 0))` 防止并发穿透；
   * 2. 拿不到锁或存在未过期 `in_flight` 立即返回 `409 IDEMPOTENCY_IN_FLIGHT`；
   * 3. `succeeded` 比对 SHA-256 请求体指纹：同体原样重放，异体返回 `422 IDEMPOTENCY_KEY_MISMATCH`；
   * 4. 绝不缓存 `5xx` 响应，遇到 5xx 或未预期异常在不可中断区标记为 `failed` 允许客户端安全重试。
   */
  readonly execute: <TBody, E, R>(
    input: IdempotencyExecutionInput,
    handler: Effect.Effect<IdempotentResponse<TBody>, E, R>,
  ) => Effect.Effect<IdempotencyOutcome<TBody>, E | AppError, R>
}

/**
 * 确定性稳定序列化：键序固定、支持 bigint；循环引用按 `TypeError` 抛出，
 * 由 `computeRequestHashEffect` 统一映射为 `BAD_REQUEST`（绝不静默降级为任意指纹）。
 */
const stableJsonStringify = configure({
  deterministic: true,
  bigint: true,
  circularValue: TypeError,
})

function computeRequestHashEffect(payload: unknown): Effect.Effect<string, AppError> {
  return Effect.try({
    try: () =>
      createHash('sha256')
        .update(stableJsonStringify(payload) ?? 'null', 'utf8')
        .digest('hex'),
    catch: (cause) =>
      appError('BAD_REQUEST', undefined, {
        cause,
        message: '请求体无法序列化，无法生成幂等指纹',
      }),
  })
}

export class IdempotencyService extends Context.Service<
  IdempotencyService,
  IdempotencyServiceShape
>()('@verluma/api/IdempotencyService') {
  static readonly layer = Layer.effect(
    IdempotencyService,
    Effect.gen(function* () {
      const db = yield* DbService

      const execute = <TBody, E, R>(
        input: IdempotencyExecutionInput,
        handler: Effect.Effect<IdempotentResponse<TBody>, E, R>,
      ): Effect.Effect<IdempotencyOutcome<TBody>, E | AppError, R> =>
        Effect.gen(function* () {
          const reqCtx = yield* CurrentRequestContext
          const actorId = reqCtx?.user?.id
          // 强制绑定登录用户隔离维度，防止调用方漏拼 userId 导致跨用户响应重放泄露
          const effectiveScope =
            actorId && !input.scope.startsWith(`${actorId}:`)
              ? `${actorId}:${input.scope}`
              : input.scope

          const requestHash = yield* computeRequestHashEffect(input.payload)
          const nowMs = yield* Clock.currentTimeMillis
          const nowInstant = Temporal.Instant.fromEpochMilliseconds(nowMs)
          const inFlightExpiresAt = Temporal.Instant.fromEpochMilliseconds(
            nowMs + Math.min(IN_FLIGHT_LEASE_MS, input.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS),
          )
          const lockKey = `${effectiveScope}:${input.key}`

          // 阶段 1：短事务内抢占事务级 advisory lock 并登记/读取三态记录（业务慢 IO 移出本锁事务）
          const claim = yield* db.withTransaction(
            Effect.gen(function* () {
              const [firstRow] = yield* db.executeRows<{ readonly locked?: unknown }>(
                sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS locked`,
              )
              if (firstRow?.locked !== true) {
                return yield* appError(
                  'IDEMPOTENCY_IN_FLIGHT',
                  { key: input.key },
                  { why: '同幂等键请求正在并发执行中', fix: '请稍后重试' },
                )
              }

              const readExisting = db.use((d) =>
                d
                  .select()
                  .from(idempotencyKeys)
                  .where(
                    and(
                      eq(idempotencyKeys.scope, effectiveScope),
                      eq(idempotencyKeys.key, input.key),
                    ),
                  )
                  .limit(1),
              )
              const leaseToken = randomUUID()
              let [record] = yield* readExisting
              while (record) {
                const existing = record
                if (Temporal.Instant.compare(existing.expiresAt, nowInstant) > 0) {
                  if (existing.status === IDEMPOTENCY_STATUS.in_flight) {
                    return yield* appError('IDEMPOTENCY_IN_FLIGHT', { key: input.key })
                  }
                  if (existing.status === IDEMPOTENCY_STATUS.succeeded) {
                    if (existing.requestHash !== requestHash) {
                      return yield* appError('IDEMPOTENCY_KEY_MISMATCH', { key: input.key })
                    }
                    return {
                      kind: 'replay' as const,
                      response: {
                        status: existing.responseStatus ?? 200,
                        ...(existing.responseHeaders !== null
                          ? { headers: existing.responseHeaders }
                          : {}),
                        body: existing.responseBody as TBody,
                      },
                    }
                  }
                }

                // 已过期或上次失败（failed）的记录允许重置为短租约 in_flight 并签发新 lease_token，
                // 防止原租约持有者延迟醒来盲写覆写新请求状态
                const renewed = yield* db.use((d) =>
                  d
                    .update(idempotencyKeys)
                    .set({
                      requestHash,
                      status: IDEMPOTENCY_STATUS.in_flight,
                      leaseToken,
                      responseStatus: null,
                      responseHeaders: null,
                      responseBody: null,
                      expiresAt: inFlightExpiresAt,
                      updatedAt: nowInstant,
                    })
                    .where(
                      and(
                        eq(idempotencyKeys.id, existing.id),
                        eq(idempotencyKeys.status, existing.status),
                        existing.leaseToken === null
                          ? isNull(idempotencyKeys.leaseToken)
                          : eq(idempotencyKeys.leaseToken, existing.leaseToken),
                        existing.status === IDEMPOTENCY_STATUS.failed
                          ? undefined
                          : lte(idempotencyKeys.expiresAt, nowInstant),
                      ),
                    )
                    .returning({ id: idempotencyKeys.id }),
                )
                if (renewed.length > 0) {
                  return { kind: 'proceed' as const, recordId: existing.id, leaseToken }
                }
                // 旧持有者可能在读取后完成；重新判定最新记录，保留成功响应。
                const refreshedRows = yield* readExisting
                record = refreshedRows[0]
              }

              const [inserted] = yield* db.use((d) =>
                d
                  .insert(idempotencyKeys)
                  .values({
                    scope: effectiveScope,
                    key: input.key,
                    requestHash,
                    status: IDEMPOTENCY_STATUS.in_flight,
                    leaseToken,
                    expiresAt: inFlightExpiresAt,
                    createdAt: nowInstant,
                    updatedAt: nowInstant,
                  })
                  .returning({ id: idempotencyKeys.id }),
              )
              if (!inserted) {
                return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
                  why: '幂等记录写入成功但未返回主键 ID',
                })
              }
              return { kind: 'proceed' as const, recordId: inserted.id, leaseToken }
            }),
          )

          if (claim.kind === 'replay') {
            return { replayed: true, response: claim.response }
          }

          const leaseFence = and(
            eq(idempotencyKeys.id, claim.recordId),
            eq(idempotencyKeys.status, IDEMPOTENCY_STATUS.in_flight),
            eq(idempotencyKeys.leaseToken, claim.leaseToken),
          )

          // 阶段 2 & 3：业务执行保持可中断，完成后零空窗进入不可中断区带严格租约 CAS 围栏回写，
          // 若租约已过期被新请求续占（0 行命中），则放弃覆写并记录告警
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(restore(handler))
              const finishedMs = yield* Clock.currentTimeMillis
              const finishedAt = Temporal.Instant.fromEpochMilliseconds(finishedMs)
              const succeededExpiresAt = Temporal.Instant.fromEpochMilliseconds(
                finishedMs + (input.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS),
              )

              if (Exit.isSuccess(exit)) {
                const response = exit.value
                // 红线：绝不缓存 5xx 服务端错误响应
                if (response.status >= 500) {
                  const updateExit = yield* Effect.uninterruptible(
                    db
                      .use((d) =>
                        d
                          .update(idempotencyKeys)
                          .set({
                            status: IDEMPOTENCY_STATUS.failed,
                            leaseToken: null,
                            updatedAt: finishedAt,
                          })
                          .where(leaseFence)
                          .returning({ id: idempotencyKeys.id }),
                      )
                      .pipe(Effect.exit),
                  )
                  if (Exit.isFailure(updateExit)) {
                    yield* Effect.logWarning(
                      `幂等 5xx 失败态回写异常（recordId=${claim.recordId}, scope=${effectiveScope}, key=${input.key}）：${Cause.pretty(updateExit.cause)}`,
                    )
                  } else if (updateExit.value.length === 0) {
                    const wideEvent = yield* CurrentWideEvent
                    wideEvent?.addField('idempotencyLeaseLost', true)
                    yield* Effect.logWarning(
                      `幂等租约已被新请求抢占，放弃 5xx 失败态回写（recordId=${claim.recordId}, scope=${effectiveScope}, key=${input.key}）`,
                    )
                  }
                  return { replayed: false, response }
                }

                const updated = yield* Effect.uninterruptible(
                  db.use((d) =>
                    d
                      .update(idempotencyKeys)
                      .set({
                        status: IDEMPOTENCY_STATUS.succeeded,
                        leaseToken: null,
                        responseStatus: response.status,
                        responseHeaders: response.headers ? { ...response.headers } : null,
                        responseBody: response.body as unknown,
                        expiresAt: succeededExpiresAt,
                        updatedAt: finishedAt,
                      })
                      .where(leaseFence)
                      .returning({ id: idempotencyKeys.id }),
                  ),
                )
                if (updated.length === 0) {
                  const wideEvent = yield* CurrentWideEvent
                  wideEvent?.addField('idempotencyLeaseLost', true)
                  yield* Effect.logWarning(
                    `幂等租约已被新请求抢占，放弃成功响应写回（recordId=${claim.recordId}, scope=${effectiveScope}, key=${input.key}）`,
                  )
                }
                return { replayed: false, response }
              }

              // 失败或中断路径：在不可中断区带租约围栏标记为 failed 允许客户端安全重试，绝不锁死 in_flight 或误杀新请求
              const failedUpdateExit = yield* Effect.uninterruptible(
                db
                  .use((d) =>
                    d
                      .update(idempotencyKeys)
                      .set({
                        status: IDEMPOTENCY_STATUS.failed,
                        leaseToken: null,
                        responseStatus: null,
                        updatedAt: finishedAt,
                      })
                      .where(leaseFence)
                      .returning({ id: idempotencyKeys.id }),
                  )
                  .pipe(Effect.exit),
              )
              if (Exit.isFailure(failedUpdateExit)) {
                yield* Effect.logWarning(
                  `幂等异常清理回写失败（recordId=${claim.recordId}, scope=${effectiveScope}, key=${input.key}）：${Cause.pretty(failedUpdateExit.cause)}`,
                )
              } else if (failedUpdateExit.value.length === 0) {
                const wideEvent = yield* CurrentWideEvent
                wideEvent?.addField('idempotencyLeaseLost', true)
                yield* Effect.logWarning(
                  `幂等租约已被新请求抢占，放弃异常清理回写（recordId=${claim.recordId}, scope=${effectiveScope}, key=${input.key}）`,
                )
              }

              return yield* Effect.failCause(exit.cause)
            }),
          )
        })

      return IdempotencyService.of({ execute })
    }),
  )
}
