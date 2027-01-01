import { Effect } from 'effect'

import { readCreation } from '#shared/ai/creation-receipt'
import { authorizeAction } from '#shared/data-scope/access'

import { originalDraft } from './queries.ts'

/** 按原操作定位本人仍未变更的草稿。仅在服务端与页面回执核对，不向模型发送正文。 */
export const verifyNoticeCreation = Effect.fnUntraced(function* (
  operationId: string,
  runId: string,
  startedAt: Temporal.Instant,
) {
  yield* authorizeAction('notice:read')
  const actor = yield* authorizeAction('notice:write')
  const proof = yield* readCreation('notice', operationId, runId)
  return proof ? yield* originalDraft(proof.id, actor.id, proof.version, startedAt) : null
})
