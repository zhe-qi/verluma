import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  stageFile,
  upload,
  rebuild,
  catalog,
  readerCatalog,
  versions,
  setAudience,
  assess,
  readEvidence,
  traceQuery,
  setDocumentEnabled,
  inspectBuild,
  resolve,
  open,
  createDocument,
  revokeRevision,
  submitRevision,
} from './service.ts'

const admin = implement(adminContract.contextEngine)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  readerCatalog: admin.readerCatalog.handler(
    handlerGen(function* ({ input }) {
      return yield* readerCatalog(input)
    }),
  ),
  readEvidence: admin.readEvidence.handler(
    handlerGen(function* ({ input }) {
      return yield* readEvidence(input)
    }),
  ),
  assess: admin.assess.handler(
    handlerGen(function* ({ input }) {
      return yield* assess(input)
    }),
  ),
  setAudience: admin.setAudience.handler(
    handlerGen(function* ({ input }) {
      return yield* setAudience(input)
    }),
  ),
  versions: admin.versions.handler(
    handlerGen(function* ({ input }) {
      return yield* versions(input)
    }),
  ),
  catalog: admin.catalog.handler(
    handlerGen(function* ({ input }) {
      return yield* catalog(input)
    }),
  ),
  rebuild: admin.rebuild.handler(
    handlerGen(function* ({ input }) {
      return yield* rebuild(input)
    }),
  ),
  upload: admin.upload.handler(
    handlerGen(function* ({ input }) {
      return yield* upload(input)
    }),
  ),
  stageFile: admin.stageFile.handler(
    handlerGen(function* ({ input }) {
      return yield* stageFile(input)
    }),
  ),
  trace: admin.trace.handler(
    handlerGen(function* ({ input }) {
      return yield* traceQuery(input)
    }),
  ),
  setEnabled: admin.setEnabled.handler(
    handlerGen(function* ({ input }) {
      return yield* setDocumentEnabled(input)
    }),
  ),
  inspect: admin.inspect.handler(
    handlerGen(function* ({ input }) {
      return yield* inspectBuild(input)
    }),
  ),
  resolve: admin.resolve.handler(
    handlerGen(function* ({ input }) {
      return yield* resolve(input)
    }),
  ),
  open: admin.open.handler(
    handlerGen(function* ({ input }) {
      return yield* open(input)
    }),
  ),
  createDocument: admin.createDocument.handler(
    handlerGen(function* ({ input }) {
      return yield* createDocument(input)
    }),
  ),
  submit: admin.submit.handler(
    handlerGen(function* ({ input }) {
      return yield* submitRevision(input)
    }),
  ),
  revoke: admin.revoke.handler(
    handlerGen(function* ({ input }) {
      return yield* revokeRevision(input)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.contextEngine, AppRouterContext>
