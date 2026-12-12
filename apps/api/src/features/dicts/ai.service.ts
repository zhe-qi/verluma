import { Effect } from 'effect'

import { canCreateProposalDictItemRepo, proposalDictItemRepo } from './ai.repo.ts'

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
