import { implement, type ContractedRouter } from '@orpc/server'

import { getDashboardOpsStats } from '#features/dashboard/service'
import { handlerGen } from '#shared/orpc'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { adminContract } from '@verluma/contract'

import {
  getCacheOverview,
  getRuntimeStatus,
  getWebhookEventById,
  invalidateAuthzCache,
  listCacheKeys,
  listWebhookEvents,
  purgeCacheByPrefix,
  reconcileWebhooks,
  replayWebhookEvent,
} from './service.ts'

const admOps = implement(adminContract.ops).$context<AppRouterContext>().use(requireAuthMiddleware)

export const adminRouter = {
  runtimeStatus: admOps.runtimeStatus.handler(
    handlerGen(function* () {
      return yield* getRuntimeStatus()
    }),
  ),
  cacheOverview: admOps.cacheOverview.handler(
    handlerGen(function* () {
      return yield* getCacheOverview()
    }),
  ),
  listCacheKeys: admOps.listCacheKeys.handler(
    handlerGen(function* ({ input }) {
      return yield* listCacheKeys(input)
    }),
  ),
  invalidateAuthzCache: admOps.invalidateAuthzCache.handler(
    handlerGen(function* () {
      return yield* invalidateAuthzCache()
    }),
  ),
  purgeCacheByPrefix: admOps.purgeCacheByPrefix.handler(
    handlerGen(function* ({ input }) {
      return yield* purgeCacheByPrefix(input)
    }),
  ),
  listWebhookEvents: admOps.listWebhookEvents.handler(
    handlerGen(function* ({ input }) {
      return yield* listWebhookEvents(input)
    }),
  ),
  getWebhookEventById: admOps.getWebhookEventById.handler(
    handlerGen(function* ({ input }) {
      return yield* getWebhookEventById(input.id)
    }),
  ),
  replayWebhookEvent: admOps.replayWebhookEvent.handler(
    handlerGen(function* ({ input }) {
      return yield* replayWebhookEvent(input.id)
    }),
  ),
  reconcileWebhooks: admOps.reconcileWebhooks.handler(
    handlerGen(function* ({ input }) {
      return yield* reconcileWebhooks(input)
    }),
  ),
  dashboardStats: admOps.dashboardStats.handler(
    handlerGen(function* ({ input }) {
      return yield* getDashboardOpsStats(input)
    }),
  ),
} satisfies ContractedRouter<typeof adminContract.ops, AppRouterContext>
