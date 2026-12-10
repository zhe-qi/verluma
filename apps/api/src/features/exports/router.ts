import { implement } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  createExportJob,
  createUsersListExportJob,
  getExportJobById,
  listExportJobs,
  presignExportDownload,
} from './service.ts'

const admExports = implement(adminContract.exports)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = admExports.router({
  list: admExports.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listExportJobs(input)
    }),
  ),
  getById: admExports.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getExportJobById(input.id)
    }),
  ),
  create: admExports.create.handler(
    handlerGen(function* ({ input }) {
      return yield* createExportJob(input)
    }),
  ),
  createUsers: admExports.createUsers.handler(
    handlerGen(function* ({ input }) {
      return yield* createUsersListExportJob(input)
    }),
  ),
  presignDownload: admExports.presignDownload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignExportDownload(input.id)
    }),
  ),
})
