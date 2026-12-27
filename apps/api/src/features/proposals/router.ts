import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { listProposals, proposalCapabilities, reviewProposal } from './service.ts'

const api = implement(adminContract.proposals)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
export const adminRouter = {
  capabilities: api.capabilities.handler(
    handlerGen(function* () {
      return yield* proposalCapabilities()
    }),
  ),
  list: api.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listProposals(input.before)
    }),
  ),
  get: api.get.handler(
    handlerGen(function* ({ input }) {
      return yield* reviewProposal(input.id)
    }),
  ),
  decide: api.decide.handler(
    handlerGen(function* ({ input }) {
      return yield* reviewProposal(input.id, input)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.proposals, AppRouterContext>
