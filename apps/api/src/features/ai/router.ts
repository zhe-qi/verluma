import { implement, type ContractedRouter } from '@orpc/server'

import {
  syncDisableSelection,
  previewDisableSelection,
  submitDisableSelection,
  disableSelectionResult,
} from '#features/ai-disable/service'
import { verifyUserSelection } from '#features/ai-runs/ai.service'
import {
  finishFormRun,
  continueRun,
  startRun,
  explainProposal,
  setTaskPreferences,
  reconcileProposal,
} from '#features/ai-runs/service'
import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  getMemory,
  changeMemory,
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

export const adminRouter = {
  getMemory: ai.getMemory.handler(
    handlerGen(function* () {
      return yield* getMemory()
    }),
  ),
  changeMemory: ai.changeMemory.handler(
    handlerGen(function* ({ input }) {
      return yield* changeMemory(input)
    }),
  ),
  setTaskPreferences: ai.setTaskPreferences.handler(
    handlerGen(function* ({ input }) {
      return yield* setTaskPreferences(input)
    }),
  ),
  reconcileProposal: ai.reconcileProposal.handler(
    handlerGen(function* ({ input }) {
      return yield* reconcileProposal(input)
    }),
  ),
  finishFormRun: ai.finishFormRun.handler(
    handlerGen(function* ({ input }) {
      return yield* finishFormRun(input)
    }),
  ),
  disableSelectionResult: ai.disableSelectionResult.handler(
    handlerGen(function* ({ input }) {
      return yield* disableSelectionResult(input)
    }),
  ),
  submitDisableSelection: ai.submitDisableSelection.handler(
    handlerGen(function* ({ input }) {
      return yield* submitDisableSelection(input)
    }),
  ),
  previewDisableSelection: ai.previewDisableSelection.handler(
    handlerGen(function* ({ input }) {
      return yield* previewDisableSelection(input)
    }),
  ),
  syncDisableSelection: ai.syncDisableSelection.handler(
    handlerGen(function* ({ input }) {
      return yield* syncDisableSelection(input)
    }),
  ),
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
} satisfies ContractedRouter<typeof adminContract.ai, AppRouterContext>
