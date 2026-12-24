import { Clock, Effect } from 'effect'
import type { z } from 'zod'

import {
  readHandoff,
  saveHandoff,
  checkQuota,
  denied,
  recordAccess,
  type ExternalAccess,
} from '#features/external/service'
import { noticeProposal } from '#features/notices/proposal'
import { noticeVersion } from '#features/notices/queries'
import { getNoticeById } from '#features/notices/service'
import type { ExternalConfig } from '#infra/external-config'
import { NoticeHandoffSchema, UuidSchema } from '@verluma/contract'

const page = '/system/notices'
export const draftInput = NoticeHandoffSchema.shape.draft.extend({ id: UuidSchema })
const targetSchema = NoticeHandoffSchema.omit({ notice: true }).extend({ id: UuidSchema })
export const permissions = noticeProposal.permissions
export const draftScopes = ['notice:read', 'notice:draft'] as const

function allowed(access: ExternalAccess) {
  return (
    permissions.every((p) => access.allowed.has(p)) &&
    draftScopes.every((scope) => access.grant.scopes.includes(scope))
  )
}

export const makeLink = Effect.fn('external.noticeLink')(function* (
  config: ExternalConfig,
  access: ExternalAccess,
  { id, ...draft }: z.output<typeof draftInput>,
) {
  if (!allowed(access) || (draft.title === undefined && draft.content === undefined)) {
    return yield* denied()
  }
  yield* checkQuota(access.actor.id, access.grant.clientId, 'draft')
  const notice = yield* getNoticeById(id)
  if (notice.status !== 'draft') {
    return yield* denied()
  }
  return yield* saveHandoff(config, access, page, {
    id,
    draft,
    expectedVersion: noticeVersion(notice),
  })
})

export const openHandoff = Effect.fn('external.openNotice')(function* (ref: string) {
  const { access, target, expires, missing } = yield* readHandoff(ref, page, permissions)
  const input = targetSchema.safeParse(target).data
  if (!input || !allowed(access)) {
    return yield* missing
  }
  const notice = yield* getNoticeById(input.id)
  if (
    notice.status !== 'draft' ||
    noticeVersion(notice) !== input.expectedVersion ||
    expires <= (yield* Clock.currentTimeMillis)
  ) {
    return yield* missing
  }
  yield* recordAccess(access, 'notice', 'open', 'draft')
  return { notice, draft: input.draft, expectedVersion: input.expectedVersion }
})
