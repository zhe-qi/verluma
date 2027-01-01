import { createHash } from 'node:crypto'

import { Effect } from 'effect'

import { currentInstant } from '#shared/current-instant'
import type { Notice } from '@verluma/contract'

import { toNotice, type NoticeRow } from './logic.ts'
import { findNoticeByIdRepo } from './repo.ts'

/** 人工编辑、改稿确认和发布审批共用同一版本，受众或置顶变化也会使旧版本失效。 */
export function noticeVersion(notice: NoticeRow | Notice) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        notice.updatedAt.toString(),
        notice.title,
        notice.content,
        notice.noticeType,
        notice.targetScope,
        notice.targetDepartmentIds,
        notice.targetRoleIds,
        notice.isPinned,
      ]),
    )
    .digest('hex')
}

export const originalDraft = Effect.fnUntraced(function* (
  id: string,
  actorId: string,
  version?: string,
  startedAt?: Temporal.Instant,
) {
  const row = yield* findNoticeByIdRepo(id, true)
  if (
    !row ||
    row.status !== 'draft' ||
    row.createdBy !== actorId ||
    row.updatedBy !== actorId ||
    !row.createdAt.equals(row.updatedAt) ||
    (startedAt && Temporal.Instant.compare(row.createdAt, startedAt) < 0) ||
    Temporal.Instant.compare(row.createdAt, yield* currentInstant) > 0
  ) {
    return null
  }
  const notice = toNotice(row)
  return noticeVersion(notice) === version ? notice : null
})
