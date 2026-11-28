import { randomUUID } from 'node:crypto'

import { Clock, Context, Effect, Layer, Option } from 'effect'

import { type AppError } from '#shared/errors'
import { requireReturningRow } from '#shared/sql-filters'
import { SseHubService } from '#shared/sse-hub'
import { type NotificationCategory } from '@verluma/contract/enums'
import { userNotifications } from '@verluma/db/schema'

import { DbService } from './db.layer.ts'

interface DeliverUserNotificationInput {
  readonly recipientId: string
  readonly category: NotificationCategory
  readonly title: string
  readonly content: string
  readonly actionUrl?: string | null
  readonly meta?: Record<string, unknown> | null
}

export interface DeliveredUserNotification {
  readonly id: string
  readonly recipientId: string
  readonly category: NotificationCategory
  readonly title: string
  readonly content: string
  readonly actionUrl: string | null
  readonly meta: Record<string, unknown> | null
  readonly createdAt: string
}

export interface InboxServiceShape {
  /**
   * 写入一条个人站内信并在当前事务提交后推送 `notification.created` SSE 实时提醒：
   * - 在 `db.withTransaction` 内调用时自动复用当前事务连接，回滚时自动取消落库与 SSE 推送；
   * - 在非事务上下文调用时立即落库并推送，确保离线可查、在线秒级弹红点。
   */
  readonly deliver: (
    input: DeliverUserNotificationInput,
  ) => Effect.Effect<DeliveredUserNotification, AppError>
}

/**
 * 统一站内信投递服务（跨切片公共基础设施端口）：
 * 供导出、导入、密码重置及后续业务切片安全写入 `user_notifications` 并联动 SSE 实时通知。
 */
export class InboxService extends Context.Service<InboxService, InboxServiceShape>()(
  '@verluma/api/InboxService',
) {
  static readonly layerLive = Layer.effect(
    InboxService,
    Effect.gen(function* () {
      const db = yield* DbService
      const maybeSseHub = yield* Effect.serviceOption(SseHubService)

      const deliver = Effect.fnUntraced(function* (input: DeliverUserNotificationInput) {
        const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
        const rows = yield* db.use((d) =>
          d
            .insert(userNotifications)
            .values({
              recipientId: input.recipientId,
              category: input.category,
              title: input.title,
              content: input.content,
              actionUrl: input.actionUrl ?? null,
              meta: input.meta ?? null,
              createdAt: now,
            })
            .returning(),
        )
        const inserted = yield* requireReturningRow(rows, '个人站内信')
        const delivered: DeliveredUserNotification = {
          id: inserted.id,
          recipientId: inserted.recipientId,
          category: inserted.category,
          title: inserted.title,
          content: inserted.content,
          actionUrl: inserted.actionUrl,
          meta: inserted.meta,
          createdAt: inserted.createdAt.toString(),
        }

        if (Option.isSome(maybeSseHub)) {
          const sseHub = maybeSseHub.value
          // 外部 SSE 广播严格延迟到事务提交后执行，避免事务回滚时客户端收到幽灵红点
          yield* db.onAfterCommit(
            sseHub
              .publish(delivered.recipientId, {
                event: 'notification.created',
                data: {
                  id: delivered.id,
                  category: delivered.category,
                  title: delivered.title,
                  content: delivered.content,
                  actionUrl: delivered.actionUrl,
                  meta: delivered.meta,
                  createdAt: delivered.createdAt,
                },
              })
              .pipe(Effect.ignore),
          )
        }

        return delivered
      })

      return InboxService.of({ deliver })
    }),
  )

  static layerStub(sink?: DeliveredUserNotification[]) {
    return Layer.succeed(
      InboxService,
      InboxService.of({
        deliver: (input) =>
          Effect.gen(function* () {
            const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
            const delivered: DeliveredUserNotification = {
              id: randomUUID(),
              recipientId: input.recipientId,
              category: input.category,
              title: input.title,
              content: input.content,
              actionUrl: input.actionUrl ?? null,
              meta: input.meta ?? null,
              createdAt: now.toString(),
            }
            sink?.push(delivered)
            return delivered
          }),
      }),
    )
  }
}
