import { implement, type ContractedRouter } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  getMyVisibleNotice,
  getUnreadSummary,
  listMyNotifications,
  scrollMyNotifications,
  scrollMyNotices,
  listMyVisibleNotices,
  markAllMyNotificationsRead,
  markMyNoticeRead,
  markMyNotificationRead,
} from './service.ts'

const admNotifications = implement(adminContract.notifications)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = {
  unreadSummary: admNotifications.unreadSummary.handler(
    handlerGen(function* () {
      return yield* getUnreadSummary()
    }),
  ),
  list: admNotifications.list.handler(
    handlerGen(function* ({ input }) {
      if (input.cursor !== undefined) {
        return yield* scrollMyNotifications(input, input.cursor)
      }
      return yield* listMyNotifications(input)
    }),
  ),
  markRead: admNotifications.markRead.handler(
    handlerGen(function* ({ input }) {
      return yield* markMyNotificationRead(input.id)
    }),
  ),
  markAllRead: admNotifications.markAllRead.handler(
    handlerGen(function* () {
      return yield* markAllMyNotificationsRead()
    }),
  ),
  listNotices: admNotifications.listNotices.handler(
    handlerGen(function* ({ input }) {
      if (input.cursor !== undefined) {
        return yield* scrollMyNotices(input, input.cursor)
      }
      return yield* listMyVisibleNotices(input)
    }),
  ),
  getNotice: admNotifications.getNotice.handler(
    handlerGen(function* ({ input }) {
      return yield* getMyVisibleNotice(input.noticeId)
    }),
  ),
  markNoticeRead: admNotifications.markNoticeRead.handler(
    handlerGen(function* ({ input }) {
      return yield* markMyNoticeRead(input.noticeId)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.notifications, AppRouterContext>
