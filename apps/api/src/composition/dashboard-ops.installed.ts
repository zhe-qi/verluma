import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { getDashboardOpsStats } from '#features/dashboard/service'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

const admDashboard = implement(adminContract.dashboard)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const dashboardOpsRouter = {
  opsStats: admDashboard.opsStats.handler(
    handlerGen(function* ({ input }) {
      return yield* getDashboardOpsStats(input)
    }),
  ),
}
