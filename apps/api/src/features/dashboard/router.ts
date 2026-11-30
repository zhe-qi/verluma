import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { getDashboardAuditStats, getDashboardOpsStats, getDashboardOverview } from './service.ts'

const admDashboard = implement(adminContract.dashboard)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const dashboardAdminRouter = admDashboard.router({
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
  opsStats: admDashboard.opsStats.handler(
    handlerGen(function* ({ input }) {
      return yield* getDashboardOpsStats(input)
    }),
  ),
})
