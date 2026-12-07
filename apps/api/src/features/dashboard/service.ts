import { createHash } from 'node:crypto'

import { Clock, Effect } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { RedisService } from '#infra/redis.layer'
import { cachedJson } from '#shared/cache'
import { currentInstant } from '#shared/current-instant'
import { toAuthzPrincipalSlice } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope, type DataScopePlan } from '#shared/scope-plan'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  type DashboardOverviewInput,
} from '@verluma/contract'
import { isPermission } from '@verluma/contract/permissions'

import {
  AI_ORG_METRICS,
  AiOrgMetricSchema,
  AiOrgMetricRangeSchema,
  buildDashboardAuditStats,
  buildDashboardOpsStats,
  buildDashboardOverview,
  RECENT_ACTIVITY_LIMIT,
  resolveDashboardWindow,
  type DashboardWindow,
} from './logic.ts'
import {
  queryOrgMetricsRepo,
  countDashboardUsersRepo,
  getActiveUserBucketCountsRepo,
  getActiveUserCountsRepo,
  getAuditBucketCountsRepo,
  getAuditTopModulesRepo,
  getLoginBucketStatsRepo,
  getLoginClientDistributionRepo,
  listRecentAuditRowsRepo,
  listRecentFailedLoginRowsRepo,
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
  const registry = yield* ModuleRegistry
  const viewer = {
    userId: actor.id,
    departmentId: actor.departmentId,
    roleIds: actor.roles.map((role) => role.id),
  }
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const stats = yield* Effect.all(
    {
      ...logStatQueries({ kind: 'SELF', ownerId: actor.id }, window),
      recentNotices: Effect.all(
        registry.dashboardMetrics.flatMap(({ recentNotices }) =>
          recentNotices ? [recentNotices(viewer, RECENT_ACTIVITY_LIMIT)] : [],
        ),
        { concurrency: 5 },
      ),
    },
    { concurrency: 5 },
  )
  return buildDashboardOverview({ window, ...stats, recentNotices: stats.recentNotices.flat() })
})

const DASHBOARD_AUDIT_CACHE_TTL_SECONDS = 15

function buildAuditStatsCacheKey(
  range: DashboardOverviewInput['range'],
  scope: DataScopePlan,
): string {
  return match(scope)
    .with({ kind: 'ALL' }, () => `cache:dashboard:audit:v1:${range}:all`)
    .with({ kind: 'SELF' }, ({ ownerId }) => `cache:dashboard:audit:v1:${range}:self:${ownerId}`)
    .with(
      { kind: 'DEPT' },
      ({ departmentId, ownerId }) =>
        `cache:dashboard:audit:v1:${range}:dept:${departmentId}:${ownerId}`,
    )
    .with({ kind: 'DEPT_SET' }, ({ departmentIds, ownerId }) => {
      const digest = createHash('sha256')
        .update([...departmentIds].sort().join(','))
        .digest('hex')
        .slice(0, 16)
      return `cache:dashboard:audit:v1:${range}:deptset:${digest}:${ownerId}`
    })
    .exhaustive()
}

const loadDashboardAuditStats = Effect.fnUntraced(function* (
  scope: DataScopePlan,
  range: DashboardOverviewInput['range'],
) {
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, range)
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

export const getDashboardAuditStats = Effect.fn('dashboard.auditStats')(function* (
  input: DashboardOverviewInput,
) {
  const actor = yield* CurrentActor
  const scope = resolveDataScope(actor)
  const result = yield* cachedJson(
    buildAuditStatsCacheKey(input.range, scope),
    DashboardAuditStatsOutputSchema,
    { ttlSeconds: DASHBOARD_AUDIT_CACHE_TTL_SECONDS },
    loadDashboardAuditStats(scope, input.range),
  )
  return result!
})

const loadDashboardOpsStats = Effect.fnUntraced(function* (
  input: DashboardOverviewInput,
  registry: ModuleRegistry['Service'],
) {
  const nowMs = yield* Clock.currentTimeMillis
  const window = resolveDashboardWindow(nowMs, input.range)
  const { asyncTaskRows, userCounts, reachRows } = yield* Effect.all(
    {
      asyncTaskRows: Effect.all(
        registry.dashboardMetrics.flatMap(({ asyncTasks }) =>
          asyncTasks ? [asyncTasks(window)] : [],
        ),
        { concurrency: 5 },
      ),
      userCounts: countDashboardUsersRepo(),
      reachRows: Effect.all(
        registry.dashboardMetrics.flatMap(({ noticeReach }) =>
          noticeReach ? [noticeReach()] : [],
        ),
        { concurrency: 5 },
      ),
    },
    { concurrency: 5 },
  )
  const noticeReach = reachRows.reduce(
    (sum, row) => ({
      publishedCount: sum.publishedCount + row.publishedCount,
      expectedReads: sum.expectedReads + row.expectedReads,
      actualReads: sum.actualReads + row.actualReads,
    }),
    { publishedCount: 0, expectedReads: 0, actualReads: 0 },
  )
  return buildDashboardOpsStats({
    window,
    asyncTaskRows: asyncTaskRows.length > 0 ? asyncTaskRows.flat() : null,
    userCounts,
    noticeReach: reachRows.length > 0 ? noticeReach : null,
  })
})

export const getDashboardOpsStats = Effect.fn('dashboard.opsStats')(function* (
  input: DashboardOverviewInput,
) {
  const redis = yield* RedisService
  const registry = yield* ModuleRegistry
  // 只有全站运维指标共享缓存。Redis 写入失败时复用本次已完成的查询，避免重复聚合。
  const load = yield* Effect.cached(loadDashboardOpsStats(input, registry))
  const snapshot = yield* redis
    .getOrSetJson(
      `dashboard:ops:v2:${registry.activeModuleIds.join(',')}:${input.range}`,
      DashboardOpsStatsOutputSchema,
      { ttlSeconds: 15 },
      load,
    )
    .pipe(Effect.catch(() => load))
  return snapshot ?? (yield* load)
})

const OrgMetricsInputSchema = z.strictObject({
  metric: AiOrgMetricSchema,
  range: AiOrgMetricRangeSchema,
})

export const queryOrgMetricsForAi = Effect.fn('ai.queryOrgMetrics')(function* (
  input: z.input<typeof OrgMetricsInputSchema>,
) {
  const parsed = OrgMetricsInputSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
  }
  const { metric, range } = parsed.data
  if (metric === 'users_by_department' && !isPermission('department:read')) {
    return yield* appError('NOT_FOUND', { resource: '部门统计' })
  }
  const definition = AI_ORG_METRICS[metric]
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    [...definition.requiredPermissions],
  )
  for (const permission of definition.requiredPermissions) {
    if (!allowed.includes(permission)) {
      return yield* appError('FORBIDDEN', { action: permission })
    }
  }
  const until = yield* currentInstant
  const since = until.subtract({ hours: { '7d': 7, '30d': 30, '90d': 90 }[range] * 24 })
  const rows = yield* queryOrgMetricsRepo(metric, resolveDataScope(actor), since, until)
  return {
    metric,
    ...(metric === 'audit_by_action' && { range }),
    countUnit: definition.countUnit,
    total: rows[0]?.total ?? 0,
    items: rows.map(({ total: _total, ...item }) => item),
  }
})
