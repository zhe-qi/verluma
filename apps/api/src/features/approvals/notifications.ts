import { and, count, desc, eq, isNull } from 'drizzle-orm'
import { Effect, Option } from 'effect'
import type { z } from 'zod'

import { CurrentTx, DbService } from '#infra/db.layer'
import { inboxNotificationValues } from '#infra/inbox.layer'
import { APPROVAL_INBOX_CHANNEL } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { createRowMapper } from '#shared/row-types'
import { SseHubService } from '#shared/sse-hub'
import {
  ApprovalNotificationSchema,
  type ApprovalEventKind,
  type ApprovalNotificationsInputSchema,
} from '@verluma/contract'
import { approvalEvents, approvalNotifications, userNotifications } from '@verluma/db/schema'

import { markMyNotificationRead } from '../notifications/service.ts'
import type { ApprovalNotificationEvent } from './ports.ts'
import {
  approvalCursorFilter,
  buildApprovalPage,
  parseApprovalCursor,
  pendingCount,
} from './queries.ts'

const mapNotification = createRowMapper(ApprovalNotificationSchema, ['readAt', 'createdAt'])

const titles: Partial<Record<ApprovalEventKind, string>> = {
  assigned: '收到审批待办',
  reminded: '审批待办提醒',
  approved: '审批已通过',
  rejected: '审批已驳回',
  withdrawn: '审批已撤回',
  expired: '审批已超时',
  executionFailed: '审批结果执行失败',
}

export const makeApprovalNotifications = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const hub = yield* Effect.serviceOption(SseHubService)

  const record = Effect.fn('approvals.recordNotification')(function* (
    event: ApprovalNotificationEvent,
  ) {
    const recipients = new Set(event.recipients)
    if (recipients.size === 0) {
      return
    }
    if (!(yield* CurrentTx)) {
      return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
        why: '审批通知必须和事件同事务落库',
      })
    }

    const title = titles[event.kind]
    if (title) {
      // 同事件重复调用须先串行锁顶层事件，避免生成无法关联的多余站内信。
      const [existingEvent] = yield* db.use((d) =>
        d
          .select({ id: approvalEvents.id })
          .from(approvalEvents)
          .where(
            and(
              eq(approvalEvents.id, event.eventId),
              eq(approvalEvents.instanceId, event.instanceId),
            ),
          )
          .for('update'),
      )
      if (!existingEvent) {
        return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '审批通知没有对应事件' })
      }
      const existing = yield* db.use((d) =>
        d
          .select({ recipientId: approvalNotifications.recipientId })
          .from(approvalNotifications)
          .where(eq(approvalNotifications.eventId, event.eventId)),
      )
      // 补投只为新增收件人写信和推送，纯状态变更事件仍通知全部相关人。
      for (const { recipientId } of existing) {
        recipients.delete(recipientId)
      }
      if (recipients.size === 0) {
        return
      }
      const missing = [...recipients]
      const now = yield* currentInstant
      for (let offset = 0; offset < missing.length; offset += 1000) {
        const batch = missing.slice(offset, offset + 1000)
        const notifications = yield* db.use((d) =>
          d
            .insert(userNotifications)
            .values(
              batch.map((recipientId) =>
                inboxNotificationValues(
                  {
                    recipientId,
                    channel: APPROVAL_INBOX_CHANNEL,
                    category: 'system',
                    title,
                    content: '打开审批中心查看详情。',
                  },
                  now,
                ),
              ),
            )
            .returning({
              notificationId: userNotifications.id,
              recipientId: userNotifications.recipientId,
            }),
        )
        yield* db.use((d) =>
          d
            .insert(approvalNotifications)
            .values(notifications.map((row) => ({ ...row, eventId: event.eventId }))),
        )
      }
    }

    if (Option.isSome(hub)) {
      yield* db.onAfterCommit(
        Effect.forEach(
          recipients,
          (recipientId) =>
            hub.value.publish(recipientId, {
              event: 'approval.changed',
              data: { instanceId: event.instanceId },
            }),
          { concurrency: 8, discard: true },
        ),
      )
    }
  })
  return { record }
})

export const listNotifications = Effect.fn('approvals.listNotifications')(function* (
  input: z.output<typeof ApprovalNotificationsInputSchema>,
) {
  const actor = yield* CurrentActor
  const db = yield* DbService
  const cursor = yield* parseApprovalCursor(input.cursor)
  const rows = yield* db.use((d) =>
    d
      .select({
        id: userNotifications.id,
        instanceId: approvalEvents.instanceId,
        kind: approvalEvents.kind,
        title: userNotifications.title,
        content: userNotifications.content,
        readAt: userNotifications.readAt,
        createdAt: userNotifications.createdAt,
      })
      .from(userNotifications)
      .innerJoin(
        approvalNotifications,
        eq(approvalNotifications.notificationId, userNotifications.id),
      )
      .innerJoin(approvalEvents, eq(approvalNotifications.eventId, approvalEvents.id))
      .where(
        and(
          eq(userNotifications.recipientId, actor.id),
          eq(approvalNotifications.recipientId, actor.id),
          input.unreadOnly ? isNull(userNotifications.readAt) : undefined,
          approvalCursorFilter(userNotifications.createdAt, userNotifications.id, cursor),
        ),
      )
      .orderBy(desc(userNotifications.createdAt), desc(userNotifications.id))
      .limit(input.limit + 1),
  )
  return buildApprovalPage(rows.map(mapNotification), input.limit)
})

export const readNotification = Effect.fn('approvals.readNotification')(function* ({
  id,
}: {
  id: string
}) {
  const result = yield* markMyNotificationRead(id, APPROVAL_INBOX_CHANNEL)
  return { id: result.id }
})

export const counts = Effect.fn('approvals.counts')(function* () {
  const actor = yield* CurrentActor
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ total: count() })
      .from(userNotifications)
      .innerJoin(
        approvalNotifications,
        eq(approvalNotifications.notificationId, userNotifications.id),
      )
      .where(
        and(
          eq(userNotifications.recipientId, actor.id),
          eq(approvalNotifications.recipientId, actor.id),
          isNull(userNotifications.readAt),
        ),
      ),
  )
  return { unread: row!.total, pending: yield* pendingCount() }
})
