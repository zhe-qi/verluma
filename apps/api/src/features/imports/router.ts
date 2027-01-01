import { implement, type ContractedRouter } from '@orpc/server'

import { requireTransferAdmission } from '#infra/transfer-policy'
import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  confirmImport,
  cancelImport,
  listImportIssues,
  downloadImportTemplate,
  getImportJobById,
  listImportFormats,
  listImportJobs,
  presignImportErrorReportDownload,
  presignImportUpload,
  preflightImport,
} from './service.ts'

const admImports = implement(adminContract.imports)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  formats: admImports.formats.handler(
    handlerGen(function* () {
      return yield* listImportFormats()
    }),
  ),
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
      yield* requireTransferAdmission
      return yield* downloadImportTemplate(input)
    }),
  ),
  presignUpload: admImports.presignUpload.handler(
    handlerGen(function* ({ input }) {
      yield* requireTransferAdmission
      return yield* presignImportUpload(input)
    }),
  ),
  preflight: admImports.preflight.handler(
    handlerGen(function* ({ input }) {
      yield* requireTransferAdmission
      return yield* preflightImport(input)
    }),
  ),
  confirm: admImports.confirm.handler(
    handlerGen(function* ({ input }) {
      yield* requireTransferAdmission
      return yield* confirmImport(input)
    }),
  ),
  cancel: admImports.cancel.handler(
    handlerGen(function* ({ input }) {
      return yield* cancelImport(input.id)
    }),
  ),
  issues: admImports.issues.handler(
    handlerGen(function* ({ input }) {
      return yield* listImportIssues(input)
    }),
  ),
  presignErrorReportDownload: admImports.presignErrorReportDownload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignImportErrorReportDownload(input.id)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.imports, AppRouterContext>
