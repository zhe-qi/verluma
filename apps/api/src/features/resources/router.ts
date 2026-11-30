import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract, clientContract } from '@verluma/contract'

import {
  confirmResourceUpload,
  getResourceById,
  listResources,
  presignResourceDownload,
  presignResourceUpload,
  removeResource,
} from './service.ts'

const cliResources = implement(clientContract.resources)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
const admResources = implement(adminContract.resources)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const resourcesClientRouter = cliResources.router({
  presignUpload: cliResources.presignUpload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignResourceUpload(input)
    }),
  ),
  confirmUpload: cliResources.confirmUpload.handler(
    handlerGen(function* ({ input }) {
      return yield* confirmResourceUpload(input, 'client')
    }),
  ),
  presignDownload: cliResources.presignDownload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignResourceDownload(input, 'client')
    }),
  ),
})

export const resourcesAdminRouter = admResources.router({
  list: admResources.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listResources(input)
    }),
  ),
  getById: admResources.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getResourceById(input.id)
    }),
  ),
  presignUpload: admResources.presignUpload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignResourceUpload(input)
    }),
  ),
  confirmUpload: admResources.confirmUpload.handler(
    handlerGen(function* ({ input }) {
      return yield* confirmResourceUpload(input, 'admin')
    }),
  ),
  presignDownload: admResources.presignDownload.handler(
    handlerGen(function* ({ input }) {
      return yield* presignResourceDownload(input, 'admin')
    }),
  ),
  remove: admResources.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeResource(input.id)
    }),
  ),
})
