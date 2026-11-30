import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  createNotice,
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

export const noticesAdminRouter = admNotices.router({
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
      return yield* createNotice(input)
    }),
  ),
  update: admNotices.update.handler(
    handlerGen(function* ({ input }) {
      return yield* updateNotice(input)
    }),
  ),
  publish: admNotices.publish.handler(
    handlerGen(function* ({ input }) {
      return yield* publishNotice(input.id)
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
})
