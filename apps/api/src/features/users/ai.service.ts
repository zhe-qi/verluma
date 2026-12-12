import { Effect } from 'effect'

import { CurrentActor } from '#shared/request-context'
import { resolveDataScope, type DataScopePlan } from '#shared/scope-plan'

import { proposalUserRepo, visibleProposalUsersRepo } from './ai.repo.ts'

export const getUserForAiProposal = Effect.fn('users.getUserForAiProposal')(function* (
  id: string,
  lock: boolean,
) {
  const actor = yield* CurrentActor
  return yield* proposalUserRepo(id, resolveDataScope(actor), lock)
})

export const listVisibleUserIdsForAiAudit = Effect.fn('users.listVisibleUserIdsForAiAudit')(
  function* (ids: readonly string[], scope: DataScopePlan) {
    const rows = yield* visibleProposalUsersRepo(ids, scope)
    const visibleIds: ReadonlySet<string> = new Set(rows.map(({ id }) => id))
    return visibleIds
  },
)
