import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  createImportJob,
  downloadImportTemplate,
  getImportJobById,
  listImportJobs,
  presignImportErrorReportDownload,
  presignImportUpload,
} from './service.ts'

const admImports = implement(adminContract.imports)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const importsAdminRouter = admImports.router({
  list: admImports.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listImportJobs(input)
    }),
  ),
  getById: admImports.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getImportJobById(input.id)
    }),
  ),
  downloadTemplate: admImports.downloadTemplate.handler(
    handlerGen(function* ({ input }) {
      return yield* downloadImportTemplate(input)
    }),
  ),
  presignUpload: admImports.presignUpload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignImportUpload(input)
    }),
  ),
  create: admImports.create.handler(
    handlerGen(function* ({ input }) {
      return yield* createImportJob(input)
    }),
  ),
  presignErrorReportDownload: admImports.presignErrorReportDownload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignImportErrorReportDownload(input.id)
    }),
  ),
})
