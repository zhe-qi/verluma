import { Clock, Effect } from 'effect'

import { RedisService } from '#infra/redis.layer'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope, type DataScopePlan } from '#shared/scope-plan'
import { DashboardOpsStatsOutputSchema, type DashboardOverviewInput } from '@verluma/contract'

import {
  buildDashboardAuditStats,
  buildDashboardOpsStats,
  buildDashboardOverview,
  RECENT_ACTIVITY_LIMIT,
  resolveDashboardWindow,
  type DashboardWindow,
} from './logic.ts'
import {
  countDashboardUsersRepo,
  getActiveUserBucketCountsRepo,
  getActiveUserCountsRepo,
  getAsyncTaskBucketStatsRepo,
  getAuditBucketCountsRepo,
  getAuditTopModulesRepo,
  getLoginBucketStatsRepo,
  getLoginClientDistributionRepo,
  getNoticeReachStatsRepo,
  listRecentAuditRowsRepo,
  listRecentFailedLoginRowsRepo,
  listRecentPublishedNoticesRepo,
} from './repo.ts'

function logStatQueries(scope: DataScopePlan, window: DashboardWindow) {
  return {
    auditBucketRows: getAuditBucketCountsRepo(scope, window),
    auditTopModules: getAuditTopModulesRepo(scope, window),
    loginBucketRows: getLoginBucketStatsRepo(scope, window),
    clientChannelRows: getLoginClientDistributionRepo(scope, window),
    recentAuditRows: listRecentAuditRowsRepo(scope, RECENT_ACTIVITY_LIMIT),
    recentFailedLoginRows: listRecentFailedLoginRowsRepo(scope, RECENT_ACTIVITY_LIMIT),
  }
}

export const getDashboardOverview = Effect.fn('dashboard.overview')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const stats = yield* Effect.all(
    {
      ...logStatQueries({ kind: 'SELF', ownerId: actor.id }, window),
      recentNotices: listRecentPublishedNoticesRepo(
        {
          userId: actor.id,
          departmentId: actor.departmentId,
          roleIds: actor.roles.map((role) => role.id),
        },
        RECENT_ACTIVITY_LIMIT,
      ),
    },
    { concurrency: 5 },
  )
  return buildDashboardOverview({ window, ...stats })
})

export const getDashboardAuditStats = Effect.fn('dashboard.auditStats')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const scope = resolveDataScope(actor)
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const { activeUserCounts, currentBucketUsers, ...stats } = yield* Effect.all(
    {
      ...logStatQueries(scope, window),
      activeUserCounts: getActiveUserCountsRepo(scope, window),
      currentBucketUsers: getActiveUserBucketCountsRepo(scope, window),
    },
    { concurrency: 5 },
  )
  return buildDashboardAuditStats({
    window,
    ...stats,
    activeUsers: { ...activeUserCounts, currentBucketUsers },
  })
})

const loadDashboardOpsStats = Effect.fnUntraced(function* (input: DashboardOverviewInput) {
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const stats = yield* Effect.all(
    {
      asyncTaskRows: getAsyncTaskBucketStatsRepo(window),
      userCounts: countDashboardUsersRepo(),
      noticeReach: getNoticeReachStatsRepo(),
    },
    { concurrency: 5 },
  )
  return buildDashboardOpsStats({ window, ...stats })
})

export const getDashboardOpsStats = Effect.fn('dashboard.opsStats')(function* (
  input: DashboardOverviewInput,
) {
  const redis = yield* RedisService
  // 只有全站运维指标共享缓存。Redis 写入失败时复用本次已完成的查询，避免重复聚合。
  const load = yield* Effect.cached(loadDashboardOpsStats(input))
  const snapshot = yield* redis
    .getOrSetJson(
      `dashboard:ops:v1:${input.range}`,
      DashboardOpsStatsOutputSchema,
      { ttlSeconds: 15 },
      load,
    )
    .pipe(Effect.catch(() => load))
  return snapshot ?? (yield* load)
})
