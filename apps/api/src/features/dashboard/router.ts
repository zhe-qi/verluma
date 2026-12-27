import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  getDashboardAuditStats,
  getDashboardOverview,
  workbenchReceipt,
  workbench,
  workbenchHistory,
  workbenchPreview,
  saveWorkbench,
  selectWorkbench,
} from './service.ts'

const admDashboard = implement(adminContract.dashboard)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  overview: admDashboard.overview.handler(
    handlerGen(function* ({ input }) {
      return yield* getDashboardOverview(input)
    }),
  ),
  auditStats: admDashboard.auditStats.handler(
    handlerGen(function* ({ input }) {
      return yield* getDashboardAuditStats(input)
    }),
  ),
  workbenchReceipt: admDashboard.workbenchReceipt.handler(
    handlerGen(function* ({ input }) {
      return yield* workbenchReceipt(input.requestId)
    }),
  ),
  workbench: admDashboard.workbench.handler(
    handlerGen(function* () {
      return yield* workbench()
    }),
  ),
  workbenchHistory: admDashboard.workbenchHistory.handler(
    handlerGen(function* ({ input }) {
      return yield* workbenchHistory(input)
    }),
  ),
  workbenchPreview: admDashboard.workbenchPreview.handler(
    handlerGen(function* ({ input }) {
      return yield* workbenchPreview(input)
    }),
  ),
  selectWorkbench: admDashboard.selectWorkbench.handler(
    handlerGen(function* ({ input }) {
      return yield* selectWorkbench(input)
    }),
  ),
  saveWorkbench: admDashboard.saveWorkbench.handler(
    handlerGen(function* ({ input }) {
      return yield* saveWorkbench(input)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.dashboard, AppRouterContext>
