import { implement } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { listOnlineSessions, revokeOnlineSession } from './service.ts'

const admSessions = implement(adminContract.sessions)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = admSessions.router({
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
