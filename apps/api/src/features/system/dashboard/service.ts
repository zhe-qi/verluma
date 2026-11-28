import { Clock, Effect } from 'effect'

import { CurrentActor } from '#shared/request-context'
import { resolveDataScope, type DataScopePlan } from '#shared/scope-plan'
import { type DashboardOverviewInput } from '@verluma/contract'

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

const getLogStats = Effect.fnUntraced(function* (scope: DataScopePlan, window: DashboardWindow) {
  return yield* Effect.all(
    {
      auditBucketRows: getAuditBucketCountsRepo(scope, window),
      auditTopModules: getAuditTopModulesRepo(scope, window),
      loginBucketRows: getLoginBucketStatsRepo(scope, window),
      clientChannelRows: getLoginClientDistributionRepo(scope, window),
      recentAuditRows: listRecentAuditRowsRepo(scope, RECENT_ACTIVITY_LIMIT),
      recentFailedLoginRows: listRecentFailedLoginRowsRepo(scope, RECENT_ACTIVITY_LIMIT),
    },
    { concurrency: 5 },
  )
})

export const getDashboardOverview = Effect.fn('dashboard.overview')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const stats = yield* getLogStats({ kind: 'SELF', ownerId: actor.id }, window)
  const recentNotices = yield* listRecentPublishedNoticesRepo(
    {
      userId: actor.id,
      departmentId: actor.departmentId,
      roleIds: actor.roles.map((role) => role.id),
    },
    RECENT_ACTIVITY_LIMIT,
  )
  return buildDashboardOverview({ window, ...stats, recentNotices })
})

export const getDashboardAuditStats = Effect.fn('dashboard.auditStats')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const scope = resolveDataScope(actor)
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const stats = yield* getLogStats(scope, window)
  const [activeUserCounts, currentBucketUsers] = yield* Effect.all(
    [getActiveUserCountsRepo(scope, window), getActiveUserBucketCountsRepo(scope, window)],
    { concurrency: 5 },
  )
  return buildDashboardAuditStats({
    window,
    ...stats,
    activeUsers: { ...activeUserCounts, currentBucketUsers },
  })
})

export const getDashboardOpsStats = Effect.fn('dashboard.opsStats')(function* (
  input: DashboardOverviewInput,
) {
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
