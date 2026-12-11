import { implement } from '@orpc/server'

import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import { counts, listNotifications, readNotification } from './notifications.ts'
import {
  catalog,
  detail,
  getDefinition,
  list,
  listDefinitions,
  listPublished,
  listVersions,
} from './queries.ts'
import {
  deleteDraft,
  publish,
  remind,
  retry,
  saveDraft,
  setActive,
  simulate,
  start,
  vote,
  withdraw,
} from './service.ts'

const approvals = implement(adminContract.approvals)
  .$context<AppRouterContext>()
  .use(requireAuthMiddleware)

export const adminRouter = approvals.router({
  catalog: approvals.catalog.handler(
    handlerGen(function* () {
      return yield* catalog()
    }),
  ),
  listDefinitions: approvals.listDefinitions.handler(
    handlerGen(function* ({ input }) {
      return yield* listDefinitions(input)
    }),
  ),
  listPublished: approvals.listPublished.handler(
    handlerGen(function* ({ input }) {
      return yield* listPublished(input)
    }),
  ),
  getDefinition: approvals.getDefinition.handler(
    handlerGen(function* ({ input }) {
      return yield* getDefinition(input)
    }),
  ),
  saveDraft: approvals.saveDraft.handler(
    handlerGen(function* ({ input }) {
      return yield* saveDraft(input)
    }),
  ),
  deleteDraft: approvals.deleteDraft.handler(
    handlerGen(function* ({ input }) {
      return yield* deleteDraft(input)
    }),
  ),
  publish: approvals.publish.handler(
    handlerGen(function* ({ input }) {
      return yield* publish(input)
    }),
  ),
  setActive: approvals.setActive.handler(
    handlerGen(function* ({ input }) {
      return yield* setActive(input)
    }),
  ),
  listVersions: approvals.listVersions.handler(
    handlerGen(function* ({ input }) {
      return yield* listVersions(input)
    }),
  ),
  simulate: approvals.simulate.handler(
    handlerGen(function* ({ input }) {
      return yield* simulate(input)
    }),
  ),
  start: approvals.start.handler(
    handlerGen(function* ({ input }) {
      return yield* start(input)
    }),
  ),
  list: approvals.list.handler(
    handlerGen(function* ({ input }) {
      return yield* list(input)
    }),
  ),
  detail: approvals.detail.handler(
    handlerGen(function* ({ input }) {
      return yield* detail(input)
    }),
  ),
  vote: approvals.vote.handler(
    handlerGen(function* ({ input }) {
      return yield* vote(input)
    }),
  ),
  withdraw: approvals.withdraw.handler(
    handlerGen(function* ({ input }) {
      return yield* withdraw(input)
    }),
  ),
  remind: approvals.remind.handler(
    handlerGen(function* ({ input }) {
      return yield* remind(input)
    }),
  ),
  retry: approvals.retry.handler(
    handlerGen(function* ({ input }) {
      return yield* retry(input)
    }),
  ),
  listNotifications: approvals.listNotifications.handler(
    handlerGen(function* ({ input }) {
      return yield* listNotifications(input)
    }),
  ),
  readNotification: approvals.readNotification.handler(
    handlerGen(function* ({ input }) {
      return yield* readNotification(input)
    }),
  ),
  counts: approvals.counts.handler(
    handlerGen(function* () {
      return yield* counts()
    }),
  ),
})
