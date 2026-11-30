import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { listOnlineSessions, revokeOnlineSession } from './service.ts'

const admSessions = implement(adminContract.sessions)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const sessionsAdminRouter = admSessions.router({
  list: admSessions.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listOnlineSessions(input)
    }),
  ),
  revoke: admSessions.revoke.handler(
    handlerGen(function* ({ input }) {
      return yield* revokeOnlineSession(input.id)
    }),
  ),
})
