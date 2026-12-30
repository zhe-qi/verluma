import { Effect } from 'effect'

import { NOTICE_PROPOSAL_PERMISSIONS } from '#features/proposals/logic'
import { requiresApproval } from '#shared/approval-bindings'
import { appError } from '#shared/errors'
import type { ProposalDiff, ProposedChange } from '@verluma/contract'

import { noticeVersion } from './queries.ts'
import { findNoticeByIdRepo } from './repo.ts'
import { updateNotice } from './service.ts'

// 预览仅返回管理台。审批版本还包括受众、类型、置顶等不允许提案修改的字段。
export const noticeProposal = {
  permissions: NOTICE_PROPOSAL_PERMISSIONS,
  preview: Effect.fnUntraced(function* (change: Extract<ProposedChange, { kind: 'notice' }>) {
    const approvalRequired = yield* requiresApproval('notice.publish')
    const row = yield* findNoticeByIdRepo(change.id, true)
    if (!row || row.status !== 'draft') {
      return null
    }
    const before = { title: row.title, content: row.content }
    const after = {
      title: change.title ?? before.title,
      content: change.content ?? before.content,
    }
    if (after.title === before.title && after.content === before.content) {
      return null
    }
    return {
      kind: change.kind,
      id: row.id,
      targetVersion: noticeVersion(row),
      approvalRequired,
      before,
      after,
    }
  }),
  execute: Effect.fnUntraced(function* (diff: Extract<ProposalDiff, { kind: 'notice' }>) {
    const saved = yield* updateNotice({
      id: diff.id,
      expectedVersion: diff.targetVersion,
      title: diff.after.title,
      content: diff.after.content,
    })
    if (
      saved.status !== 'draft' ||
      saved.title !== diff.after.title ||
      saved.content !== diff.after.content
    ) {
      return yield* appError(
        'CONFLICT',
        { resource: '公告草稿' },
        { message: '保存结果与预览不一致' },
      )
    }
    return { kind: diff.kind, id: saved.id, updatedAt: saved.updatedAt }
  }),
}
