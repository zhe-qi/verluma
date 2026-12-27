import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { openHandoff } from './service.ts'

const external = implement(adminContract.externalNotices)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
export const adminRouter = {
  open: external.open.handler(
    handlerGen(function* ({ input }) {
      return yield* openHandoff(input.ref)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.externalNotices, AppRouterContext>
