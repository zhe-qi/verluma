import { randomUUID } from 'node:crypto'

import { Effect, Layer } from 'effect'

import { InboxService, type DeliveredUserNotification } from '#infra/inbox.layer'
import { currentInstant } from '#shared/current-instant'

/** 对称测试 Stub Layer：内存记录站内通知投递，无需真实 DB 与 SSE */
export function inboxLayerStub(sink?: DeliveredUserNotification[]) {
  return Layer.succeed(
    InboxService,
    InboxService.of({
      deliver: (input) =>
        Effect.gen(function* () {
          const now = yield* currentInstant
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
