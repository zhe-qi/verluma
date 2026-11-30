import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract, clientContract, publicContract } from '@verluma/contract'

import {
  createParam,
  getClientParamByKey,
  getParamByKey,
  getPublicStartupParams,
  listParams,
  listParamsCursor,
  listPublicParams,
  removeParam,
  updateParam,
} from './service.ts'

const pubParams = implement(publicContract.params).$context<AppRouterContext>()
const cliParams = implement(clientContract.params)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
const admParams = implement(adminContract.params)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const paramsPublicRouter = pubParams.router({
  startup: pubParams.startup.handler(
    handlerGen(function* () {
      return yield* getPublicStartupParams()
    }),
  ),
  list: pubParams.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listPublicParams(input)
    }),
  ),
})

export const paramsClientRouter = cliParams.router({
  getByKey: cliParams.getByKey.handler(
    handlerGen(function* ({ input }) {
      return yield* getClientParamByKey(input.key)
    }),
  ),
})

export const paramsAdminRouter = admParams.router({
  list: admParams.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listParams(input)
    }),
  ),
  listCursor: admParams.listCursor.handler(
    handlerGen(function* ({ input }) {
      return yield* listParamsCursor(input)
    }),
  ),
  getByKey: admParams.getByKey.handler(
    handlerGen(function* ({ input }) {
      return yield* getParamByKey(input.key)
    }),
  ),
  create: admParams.create.handler(
    handlerGen(function* ({ input }) {
      return yield* createParam(input)
    }),
  ),
  update: admParams.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateParam(input)
    }),
  ),
  remove: admParams.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeParam(input.id)
    }),
  ),
})
