import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { getAuditLogById, listAuditLogs, listLoginLogs } from './service.ts'

const admAuditLogs = implement(adminContract.auditLogs)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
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
} satisfies ContractedRouter<typeof adminContract.auditLogs, AppRouterContext>
