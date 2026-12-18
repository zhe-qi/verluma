import { implement } from '@orpc/server'

import { verifyUserSelection } from '#features/ai-runs/ai.service'
import { continueRun, startRun, explainProposal } from '#features/ai-runs/service'
import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  getConversation,
  listAuditConversations,
  listAuditMessages,
  listAuditToolExecutions,
  listConversations,
  listMessages,
  listModels,
  predictMessage,
  removeConversation,
  renameConversation,
} from './service.ts'

const ai = implement(adminContract.ai).$context<AppRouterContext>().use(requireAuthMiddleware)

export const adminRouter = ai.router({
  explainProposal: ai.explainProposal.handler(
    handlerGen(function* ({ input }) {
      return yield* explainProposal(input.id)
    }),
  ),
  verifyUserSelection: ai.verifyUserSelection.handler(
    handlerGen(function* ({ input }) {
      return yield* verifyUserSelection(input)
    }),
  ),
  startRun: ai.startRun.handler(
    handlerGen(function* ({ input }) {
      return yield* startRun(input)
    }),
  ),
  continueRun: ai.continueRun.handler(
    handlerGen(function* ({ input }) {
      return yield* continueRun(input)
    }),
  ),
  predictMessage: ai.predictMessage.handler(
    handlerGen(function* ({ input }) {
      return yield* predictMessage(input)
    }),
  ),
  listModels: ai.listModels.handler(
    handlerGen(function* () {
      return yield* listModels()
    }),
  ),
  listConversations: ai.listConversations.handler(
    handlerGen(function* ({ input }) {
      return yield* listConversations(input)
    }),
  ),
  getConversation: ai.getConversation.handler(
    handlerGen(function* ({ input }) {
      return yield* getConversation(input.id, input.approvalExecutionIds)
    }),
  ),
  listMessages: ai.listMessages.handler(
    handlerGen(function* ({ input }) {
      return yield* listMessages(input)
    }),
  ),
  renameConversation: ai.renameConversation.handler(
    handlerGen(function* ({ input }) {
      return yield* renameConversation(input)
    }),
  ),
  removeConversation: ai.removeConversation.handler(
    handlerGen(function* ({ input }) {
      return yield* removeConversation(input.id)
    }),
  ),
  listAuditConversations: ai.listAuditConversations.handler(
    handlerGen(function* ({ input }) {
      return yield* listAuditConversations(input)
    }),
  ),
  listAuditMessages: ai.listAuditMessages.handler(
    handlerGen(function* ({ input }) {
      return yield* listAuditMessages(input)
    }),
  ),
  listAuditToolExecutions: ai.listAuditToolExecutions.handler(
    handlerGen(function* ({ input }) {
      return yield* listAuditToolExecutions(input)
    }),
  ),
})
