import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract, clientContract, publicContract } from '@verluma/contract'

import {
  createDictItem,
  createDictType,
  createDictTypeOnce,
  getDictTypeById,
  getPublicDictByCode,
  listDictItems,
  listDictTypes,
  moveDictItem,
  removeDictItem,
  removeDictType,
  updateDictItem,
  updateDictType,
} from './service.ts'

const pubDicts = implement(publicContract.dicts).$context<AppRouterContext>()
const cliDicts = implement(clientContract.dicts)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)
const admDicts = implement(adminContract.dicts)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const publicRouter = pubDicts.router({
  getByCode: pubDicts.getByCode.handler(
    handlerGen(function* ({ input }) {
      return yield* getPublicDictByCode(input.code)
    }),
  ),
})

export const clientRouter = {
  getByCode: cliDicts.getByCode.handler(
    handlerGen(function* ({ input }) {
      return yield* getPublicDictByCode(input.code)
    }),
  ),
} satisfies ContractedRouter<typeof clientContract.dicts, AppRouterContext>

export const adminRouter = {
  list: admDicts.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listDictTypes(input)
    }),
  ),
  getById: admDicts.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getDictTypeById(input.id)
    }),
  ),
  create: admDicts.create.handler(
    handlerGen(function* ({ input }) {
      const { operationId, runId, ...values } = input
      return operationId
        ? yield* createDictTypeOnce(values, operationId, runId)
        : yield* createDictType(values)
    }),
  ),
  update: admDicts.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateDictType(input)
    }),
  ),
  remove: admDicts.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeDictType(input.id)
    }),
  ),
  listItems: admDicts.listItems.handler(
    handlerGen(function* ({ input }) {
      return yield* listDictItems(input)
    }),
  ),
  createItem: admDicts.createItem.handler(
    handlerGen(function* ({ input }) {
      return yield* createDictItem(input)
    }),
  ),
  updateItem: admDicts.updateItem.handler(
    handlerGen(function* ({ input }) {
      return yield* updateDictItem(input)
    }),
  ),
  moveItem: admDicts.moveItem.handler(
    handlerGen(function* ({ input }) {
      return yield* moveDictItem(input)
    }),
  ),
  removeItem: admDicts.removeItem.handler(
    handlerGen(function* ({ input }) {
      return yield* removeDictItem(input.id)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.dicts, AppRouterContext>
