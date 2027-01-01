import { Effect } from 'effect'

import { readCreation } from '#shared/ai/creation-receipt'
import { authorizeAction } from '#shared/data-scope/access'

import {
  canCreateProposalDictItemRepo,
  findFreshDictCreationRepo,
  proposalDictItemRepo,
} from './ai.repo.ts'

export const verifyDictCreation = Effect.fn('dicts.verifyCreation')(function* (
  code: string,
  startedAt: Temporal.Instant,
  operationId?: string,
  runId?: string,
) {
  yield* authorizeAction('dict:read')
  const actor = yield* authorizeAction('dict:write')
  const proof = operationId ? yield* readCreation('dict', operationId, runId) : null
  if (operationId && !proof) {
    return null
  }
  return yield* findFreshDictCreationRepo(code, actor.id, startedAt, proof?.id)
})

/** AI 写提案读取目标字典项；`lock` 为真时随审批事务加锁核对漂移。 */
export const getDictItemForAiProposal = Effect.fn('dicts.getItemForAiProposal')(function* (
  id: string,
  lock: boolean,
) {
  return yield* proposalDictItemRepo(id, lock)
})

/** AI 写提案校验新增字典项的父类型可用性与值唯一性；`lock` 为真时随审批事务加锁。 */
export const canCreateDictItemForAiProposal = Effect.fn('dicts.canCreateItemForAiProposal')(
  function* (typeId: string, value: string, lock: boolean) {
    return yield* canCreateProposalDictItemRepo(typeId, value, lock)
  },
)
