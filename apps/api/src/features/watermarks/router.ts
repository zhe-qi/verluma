import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  issueWatermark,
  listWatermarkRecords,
  lookupWatermark,
  reportWatermarkTamper,
} from './service.ts'

const admWatermarks = implement(adminContract.watermarks)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = admWatermarks.router({
  issue: admWatermarks.issue.handler(
    handlerGen(function* ({ input }) {
      return yield* issueWatermark(input)
    }),
  ),
  reportTamper: admWatermarks.reportTamper.handler(
    handlerGen(function* ({ input }) {
      return yield* reportWatermarkTamper(input)
    }),
  ),
  lookup: admWatermarks.lookup.handler(
    handlerGen(function* ({ input }) {
      return yield* lookupWatermark(input)
    }),
  ),
  list: admWatermarks.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listWatermarkRecords(input)
    }),
  ),
})
