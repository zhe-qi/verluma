import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  DASHBOARD_CLIENT_CHANNEL_KEYS,
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  DashboardOverviewOutputSchema,
  type DashboardClientChannelKey,
  type DashboardRange,
} from '@verluma/contract'

import {
  buildClientDistribution,
  buildDashboardAuditStats,
  buildDashboardOpsStats,
  buildDashboardOverview,
  buildModuleActivity,
  buildSparkline,
  buildTimeBuckets,
  classifyLoginChannel,
  resolveDashboardWindow,
  type AsyncTaskBucketStatRow,
  type AsyncTaskSource,
  type AuditBucketCountRow,
  type AuditModuleCountRow,
  type AuditOperationRow,
  type ClientChannelCountRow,
  type DashboardWindow,
  type LoginActivityRow,
  type LoginBucketStatRow,
  type NoticeReachSnapshot,
  type PublishedNoticeRow,
} from './logic.ts'

const NOW_MS = 1_750_000_000_000
const RANGES: readonly DashboardRange[] = ['7d', '30d', '90d']
const EXPECTED_BUCKETS: Readonly<Record<DashboardRange, number>> = {
  '7d': 7,
  '30d': 30,
  '90d': 13,
}

const resourceTypeArb = fc.constantFrom(
  'user',
  'role',
  'department',
  'dict',
  'param',
  'notice',
  'webhook_event',
  'ops_cache',
  'custom_module',
)
const asyncSourceArb = fc.constantFrom<AsyncTaskSource>('webhook', 'export', 'import')
const channelArb = fc.constantFrom<DashboardClientChannelKey>(...DASHBOARD_CLIENT_CHANNEL_KEYS)

function toInstant(window: DashboardWindow, fraction: number): Temporal.Instant {
  const span = window.endMs - window.previousStartMs
  const clamped = Math.min(0.999, Math.max(0, fraction))
  return Temporal.Instant.fromEpochMilliseconds(window.previousStartMs + Math.floor(span * clamped))
}

interface NoticeSpec {
  readonly offset: number
}

function makeSource(
  range: DashboardRange,
  auditSpecs: ReadonlyArray<{ readonly bucketOffset: number; readonly resourceType: string }>,
  loginSpecs: ReadonlyArray<{
    readonly bucketOffset: number
    readonly totalCount: number
    readonly attemptCount: number
    readonly successCount: number
    readonly channel: DashboardClientChannelKey
  }>,
  asyncSpecs: ReadonlyArray<{
    readonly source: AsyncTaskSource
    readonly bucketOffset: number
    readonly successCount: number
    readonly failureCount: number
  }>,
  noticeSpecs: readonly NoticeSpec[],
  userCounts: { readonly total: number; readonly active: number },
  noticeReach: NoticeReachSnapshot,
) {
  const window = resolveDashboardWindow(NOW_MS, range)
  const toBucketIndex = (offset: number) => (offset < 0 ? -1 : offset % window.bucketCount)

  const auditBucketRows: AuditBucketCountRow[] = auditSpecs.map((spec) => ({
    bucketIndex: toBucketIndex(spec.bucketOffset),
    count: 1,
  }))
  const moduleCounts = new Map<string, number>()
  let currentTotalOps = 0
  for (const spec of auditSpecs) {
    if (toBucketIndex(spec.bucketOffset) >= 0) {
      currentTotalOps += 1
      moduleCounts.set(spec.resourceType, (moduleCounts.get(spec.resourceType) ?? 0) + 1)
    }
  }
  const auditTopModules: AuditModuleCountRow[] = [...moduleCounts.entries()]
    .sort((a, b) => (b[1] - a[1] !== 0 ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, 5)
    .map(([resourceType, count]) => ({ resourceType, count }))

  const loginBucketRows: LoginBucketStatRow[] = loginSpecs.map((spec) => ({
    bucketIndex: toBucketIndex(spec.bucketOffset),
    totalCount: spec.totalCount,
    attemptCount: spec.attemptCount,
    successCount: Math.min(spec.attemptCount, spec.successCount),
  }))
  const clientChannelRows: ClientChannelCountRow[] = loginSpecs
    .filter((spec) => toBucketIndex(spec.bucketOffset) >= 0)
    .map((spec) => ({ channel: spec.channel, count: spec.totalCount }))

  const currentBucketUsers = loginSpecs
    .filter((spec) => toBucketIndex(spec.bucketOffset) >= 0)
    .map((spec) => ({
      bucketIndex: toBucketIndex(spec.bucketOffset),
      count: spec.totalCount,
    }))

  const asyncTaskRows: AsyncTaskBucketStatRow[] = asyncSpecs.map((spec) => ({
    source: spec.source,
    bucketIndex: toBucketIndex(spec.bucketOffset),
    successCount: spec.successCount,
    failureCount: spec.failureCount,
  }))

  const recentAuditRows: AuditOperationRow[] = auditSpecs.slice(0, 10).map((spec, index) => ({
    id: `audit-${index}`,
    actorId: 'actor-1',
    actorName: '管理员',
    action: 'user:update',
    resourceType: spec.resourceType,
    resourceId: null,
    occurredAt: toInstant(window, (index + 1) / 100),
  }))
  const recentFailedLoginRows: LoginActivityRow[] = loginSpecs.slice(0, 10).map((_, index) => ({
    id: `login-${index}`,
    userId: `user-${index}`,
    username: `user${index}`,
    userName: '测试用户',
    eventType: 'login_failed',
    status: 'failed',
    failureReason: '密码错误',
    ipAddress: '127.0.0.1',
    userAgent: 'Mozilla/5.0 Chrome/120',
    occurredAt: toInstant(window, (index + 1) / 100),
  }))
  const recentNotices: PublishedNoticeRow[] = noticeSpecs.map((spec, index) => ({
    id: `notice-${index}`,
    title: '系统公告',
    noticeType: 'announcement',
    publishedAt: toInstant(window, spec.offset / 1000),
    createdAt: toInstant(window, spec.offset / 1000),
  }))

  return {
    window,
    auditBucketRows,
    auditTopModules,
    loginBucketRows,
    clientChannelRows,
    activeUsers: {
      currentActiveUsers: currentTotalOps,
      previousActiveUsers: auditSpecs.length - currentTotalOps,
      currentBucketUsers,
    },
    asyncTaskRows,
    recentAuditRows,
    recentFailedLoginRows,
    recentNotices,
    userCounts,
    noticeReach,
  }
}

const auditArb = fc.array(
  fc.record({
    bucketOffset: fc.integer({ min: -1, max: 30 }),
    resourceType: resourceTypeArb,
  }),
  { maxLength: 30 },
)
const loginArb = fc.array(
  fc.integer({ min: 0, max: 10 }).chain((totalCount) =>
    fc.integer({ min: 0, max: totalCount }).chain((attemptCount) =>
      fc.record({
        bucketOffset: fc.integer({ min: -1, max: 30 }),
        totalCount: fc.constant(totalCount),
        attemptCount: fc.constant(attemptCount),
        successCount: fc.integer({ min: 0, max: attemptCount }),
        channel: channelArb,
      }),
    ),
  ),
  { maxLength: 30 },
)
const asyncArb = fc.array(
  fc.record({
    source: asyncSourceArb,
    bucketOffset: fc.integer({ min: -1, max: 30 }),
    successCount: fc.integer({ min: 0, max: 20 }),
    failureCount: fc.integer({ min: 0, max: 20 }),
  }),
  { maxLength: 30 },
)
const noticeArb = fc.array(fc.record({ offset: fc.integer({ min: 0, max: 999 }) }), {
  maxLength: 10,
})
const userCountArb = fc.record({
  total: fc.integer({ min: 0, max: 1000 }),
  active: fc.integer({ min: 0, max: 1000 }),
})
const noticeReachArb = fc.record({
  publishedCount: fc.integer({ min: 0, max: 50 }),
  expectedReads: fc.integer({ min: 0, max: 500 }),
  actualReads: fc.integer({ min: 0, max: 500 }),
})

describe('dashboard logic（property-based）', () => {
  it('任意统计周期的桶数量恒等于 7 / 30 / 13', () => {
    for (const range of RANGES) {
      const window = resolveDashboardWindow(NOW_MS, range)
      expect(buildTimeBuckets(window)).toHaveLength(EXPECTED_BUCKETS[range])
    }
  })

  it('sparkline 长度恒为 12 且全部非负', async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: -1000, max: 1000 }), { maxLength: 60 }), (values) => {
        const spark = buildSparkline(values)
        expect(spark).toHaveLength(12)
        expect(spark.every((value) => value >= 0)).toBe(true)
      }),
    )
  })

  it('Top 5 长度不超过 5 且计数严格降序', async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            resourceType: resourceTypeArb,
            count: fc.integer({ min: 1, max: 100 }),
          }),
          { maxLength: 20 },
        ),
        (rows) => {
          const total = rows.reduce((sum, row) => sum + row.count, 0)
          const activity = buildModuleActivity(rows, total)
          expect(activity.items.length).toBeLessThanOrEqual(5)
          for (let index = 1; index < activity.items.length; index += 1) {
            const previous = activity.items[index - 1]?.count ?? 0
            const current = activity.items[index]?.count ?? 0
            expect(previous).toBeGreaterThanOrEqual(current)
          }
          expect(activity.items.every((item) => item.share >= 0 && item.share <= 100)).toBe(true)
          expect(activity.topShare).toBeGreaterThanOrEqual(0)
          expect(activity.topShare).toBeLessThanOrEqual(100)
        },
      ),
    )
  })

  it('终端分布：分类结果合法且占比恒在 [0, 100]', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.record({ channel: channelArb, count: fc.integer({ min: 0, max: 100 }) }), {
          maxLength: 20,
        }),
        fc.array(fc.string(), { maxLength: 40 }),
        (channelRows, userAgents) => {
          const distribution = buildClientDistribution(channelRows)
          const expectedTotal = channelRows.reduce((sum, row) => sum + row.count, 0)
          expect(distribution.total).toBe(expectedTotal)
          for (const item of distribution.items) {
            expect(['desktop_web', 'mobile', 'open_api', 'other']).toContain(item.key)
            expect(item.share).toBeGreaterThanOrEqual(0)
            expect(item.share).toBeLessThanOrEqual(100)
          }
          for (const userAgent of userAgents) {
            expect(['desktop_web', 'mobile', 'open_api', 'other']).toContain(
              classifyLoginChannel(userAgent),
            )
          }
        },
      ),
    )
  })

  it('任意数据下雷达分数 / 基线均在 [0, 100] 整数区间', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...RANGES),
        auditArb,
        loginArb,
        asyncArb,
        noticeArb,
        userCountArb,
        noticeReachArb,
        (range, auditSpecs, loginSpecs, asyncSpecs, noticeSpecs, userCounts, noticeReach) => {
          const output = buildDashboardOpsStats(
            makeSource(
              range,
              auditSpecs,
              loginSpecs,
              asyncSpecs,
              noticeSpecs,
              userCounts,
              noticeReach,
            ),
          )
          expect(() => DashboardOpsStatsOutputSchema.parse(output)).not.toThrow()
          const reachPercent =
            noticeReach.expectedReads === 0 || noticeReach.publishedCount === 0
              ? 100
              : Math.min(100, (noticeReach.actualReads / noticeReach.expectedReads) * 100)
          const displayedPercent = Math.round(reachPercent * 10) / 10
          expect(
            output.healthRadar.find((dimension) => dimension.key === 'notice_reach')?.current,
          ).toBe(Math.round(displayedPercent))
          for (const dimension of output.healthRadar) {
            expect(Number.isInteger(dimension.current)).toBe(true)
            expect(Number.isInteger(dimension.baseline)).toBe(true)
            expect(dimension.current).toBeGreaterThanOrEqual(0)
            expect(dimension.current).toBeLessThanOrEqual(100)
            expect(dimension.baseline).toBeGreaterThanOrEqual(0)
            expect(dimension.baseline).toBeLessThanOrEqual(100)
          }
        },
      ),
    )
  })

  it('任意数据下完整输出恒满足契约 Schema、动态不超过 10 条且倒序', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...RANGES),
        auditArb,
        loginArb,
        asyncArb,
        noticeArb,
        userCountArb,
        noticeReachArb,
        (range, auditSpecs, loginSpecs, asyncSpecs, noticeSpecs, userCounts, noticeReach) => {
          const source = makeSource(
            range,
            auditSpecs,
            loginSpecs,
            asyncSpecs,
            noticeSpecs,
            userCounts,
            noticeReach,
          )
          const output = buildDashboardOverview(source)
          const audit = buildDashboardAuditStats(source)
          expect(() => DashboardOverviewOutputSchema.parse(output)).not.toThrow()
          expect(() => DashboardAuditStatsOutputSchema.parse(audit)).not.toThrow()
          expect(audit.trend).toEqual(output.trend)
          expect(audit.kpis.slice(1)).toEqual(output.kpis)
          expect(audit.recentActivities).not.toContainEqual(
            expect.objectContaining({ kind: 'notice' }),
          )
          expect(output.trend.points).toHaveLength(EXPECTED_BUCKETS[range])
          expect(output.kpis.every((kpi) => kpi.spark.length === 12)).toBe(true)
          expect(output.recentActivities.length).toBeLessThanOrEqual(10)
          const timestamps = output.recentActivities.map(
            (item) => Temporal.Instant.from(item.createdAt).epochMilliseconds,
          )
          const sorted = [...timestamps].sort((left, right) => right - left)
          expect(timestamps).toEqual(sorted)
        },
      ),
    )
  })
})
