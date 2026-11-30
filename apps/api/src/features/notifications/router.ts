import { handlerGen } from '@orpc/effect'
import { implement } from '@orpc/server'

import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  getUnreadSummary,
  listMyNotifications,
  listMyVisibleNotices,
  markAllMyNotificationsRead,
  markMyNoticeRead,
  markMyNotificationRead,
} from './service.ts'

const admNotifications = implement(adminContract.notifications)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const notificationsAdminRouter = admNotifications.router({
  unreadSummary: admNotifications.unreadSummary.handler(
    handlerGen(function* () {
      return yield* getUnreadSummary()
    }),
  ),
  list: admNotifications.list.handler(
    handlerGen(function* ({ input }) {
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
      return yield* listMyVisibleNotices(input)
    }),
  ),
  markNoticeRead: admNotifications.markNoticeRead.handler(
    handlerGen(function* ({ input }) {
      return yield* markMyNoticeRead(input.noticeId)
    }),
  ),
})
