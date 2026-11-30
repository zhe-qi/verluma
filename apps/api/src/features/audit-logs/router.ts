import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { getAuditLogById, listAuditLogs, listLoginLogs } from './service.ts'

const admAuditLogs = implement(adminContract.auditLogs)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const auditLogsAdminRouter = admAuditLogs.router({
  list: admAuditLogs.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listAuditLogs(input)
    }),
  ),
  getById: admAuditLogs.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getAuditLogById(input.id)
    }),
  ),
  listLoginLogs: admAuditLogs.listLoginLogs.handler(
    handlerGen(function* ({ input }) {
      return yield* listLoginLogs(input)
    }),
  ),
})
