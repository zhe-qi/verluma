import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  createNotice,
  createNoticeOnce,
  getNoticeById,
  listNotices,
  publishNotice,
  removeNotice,
  revokeNotice,
  updateNotice,
} from './service.ts'

const admNotices = implement(adminContract.notices)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  list: admNotices.list.handler(
    handlerGen(function* ({ input }) {
      return yield* listNotices(input)
    }),
  ),
  getById: admNotices.getById.handler(
    handlerGen(function* ({ input }) {
      return yield* getNoticeById(input.id)
    }),
  ),
  create: admNotices.create.handler(
    handlerGen(function* ({ input }) {
      const { operationId, runId, ...values } = input
      return operationId
        ? yield* createNoticeOnce(values, operationId, runId)
        : yield* createNotice(values)
    }),
  ),
  update: admNotices.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateNotice(input)
    }),
  ),
  publish: admNotices.publish.handler(
    handlerGen(function* ({ input }) {
      return yield* publishNotice(input.id, input.expectedVersion)
    }),
  ),
  revoke: admNotices.revoke.handler(
    handlerGen(function* ({ input }) {
      return yield* revokeNotice(input.id)
    }),
  ),
  remove: admNotices.remove.handler(
    handlerGen(function* ({ input }) {
      return yield* removeNotice(input.id)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.notices, AppRouterContext>
