import { implement } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { getDashboardAuditStats, getDashboardOverview } from './service.ts'

const admDashboard = implement(adminContract.dashboard)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = admDashboard.router({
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
})
