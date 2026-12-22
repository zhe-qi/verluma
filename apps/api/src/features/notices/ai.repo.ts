import { and, eq, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { notices } from '@verluma/db/schema'

/** 仅核对本人新建、尚未编辑或发布的公告，不把正文或创建人返回助手。 */
export const matchesNewDraftRepo = Effect.fnUntraced(function* (
  actorId: string,
  id: string,
  createdAt: Temporal.Instant,
  values: { title: string; content: string },
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: notices.id })
      .from(notices)
      .where(
        and(
          eq(notices.id, id),
          eq(notices.createdBy, actorId),
          eq(notices.updatedBy, actorId),
          eq(notices.status, 'draft'),
          isNull(notices.deletedAt),
          eq(notices.createdAt, createdAt),
          eq(notices.updatedAt, createdAt),
          eq(notices.title, values.title),
          eq(notices.content, values.content),
        ),
      ),
  )
  return Boolean(row)
})
