import { createHash } from 'node:crypto'

import type { Notice } from '@verluma/contract'

import type { NoticeRow } from './logic.ts'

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
