import { describe, expect, it } from 'vitest'

import {
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  DashboardOverviewOutputSchema,
  type DashboardRange,
} from '@verluma/contract'

import {
  buildClientDistribution,
  buildDashboardAuditStats,
  buildDashboardOpsStats,
  buildDashboardOverview,
  buildModuleActivity,
  buildRecentActivities,
  buildSparkline,
  buildTimeBuckets,
  classifyLoginChannel,
  computeAsyncRate,
  computeDeltaPercent,
  computeLoginSuccessRate,
  formatModuleLabel,
  resolveDashboardWindow,
  type AuditOperationRow,
  type DashboardWindow,
  type LoginActivityRow,
  type PublishedNoticeRow,
} from './logic.ts'

const NOW_MS = 1_750_000_000_000
const MS_PER_DAY = 86_400_000

type DashboardFixture = Parameters<typeof buildDashboardOverview>[0] &
  Parameters<typeof buildDashboardAuditStats>[0] &
  Parameters<typeof buildDashboardOpsStats>[0]

function makeSource(
  range: DashboardRange,
  overrides: Partial<DashboardFixture> = {},
): DashboardFixture {
  const window = resolveDashboardWindow(NOW_MS, range)
  return {
    window,
    auditBucketRows: [],
    auditTopModules: [],
    loginBucketRows: [],
    clientChannelRows: [],
    activeUsers: {
      currentActiveUsers: 0,
      previousActiveUsers: 0,
      currentBucketUsers: [],
    },
    asyncTaskRows: [],
    recentAuditRows: [],
    recentFailedLoginRows: [],
    recentNotices: [],
    userCounts: { total: 0, active: 0 },
    noticeReach: { publishedCount: 0, expectedReads: 0, actualReads: 0 },
    ...overrides,
  }
}

function instantAt(window: DashboardWindow, fraction: number): Temporal.Instant {
  const span = window.endMs - window.previousStartMs
  return Temporal.Instant.fromEpochMilliseconds(
    window.previousStartMs + Math.floor(span * fraction),
  )
}

function makeAuditRow(
  id: string,
  occurredAt: Temporal.Instant,
  resourceType: string,
  actorName = '管理员',
): AuditOperationRow {
  return {
    id,
    actorId: 'actor-1',
    actorName,
    action: 'user:update',
    resourceType,
    resourceId: null,
    occurredAt,
  }
}

function makeLoginRow(
  id: string,
  occurredAt: Temporal.Instant,
  overrides: Partial<LoginActivityRow> = {},
): LoginActivityRow {
  return {
    id,
    userId: `user-${id}`,
    username: `user${id}`,
    userName: '测试用户',
    eventType: 'login_success',
    status: 'success',
    failureReason: null,
    ipAddress: '127.0.0.1',
    userAgent: 'Mozilla/5.0 Chrome/120.0',
    occurredAt,
    ...overrides,
  }
}

function makeNoticeRow(
  id: string,
  publishedAt: Temporal.Instant,
  title = '系统维护通知',
): PublishedNoticeRow {
  return {
    id,
    title,
    noticeType: 'announcement',
    publishedAt,
    createdAt: publishedAt,
  }
}

describe('dashboard 窗口解析与分桶', () => {
  it('7d / 30d 按日分桶，90d 按周分桶且窗口长度为 91 天', () => {
    const seven = resolveDashboardWindow(NOW_MS, '7d')
    expect(seven.bucketCount).toBe(7)
    expect(seven.granularity).toBe('day')
    expect(seven.endMs).toBe(NOW_MS)
    expect(seven.currentStartMs).toBe(NOW_MS - 7 * MS_PER_DAY)
    expect(seven.previousStartMs).toBe(NOW_MS - 14 * MS_PER_DAY)

    const thirty = resolveDashboardWindow(NOW_MS, '30d')
    expect(thirty.bucketCount).toBe(30)
    expect(thirty.granularity).toBe('day')
    expect(thirty.currentStartMs).toBe(NOW_MS - 30 * MS_PER_DAY)

    const ninety = resolveDashboardWindow(NOW_MS, '90d')
    expect(ninety.bucketCount).toBe(13)
    expect(ninety.granularity).toBe('week')
    expect(ninety.bucketMs).toBe(7 * MS_PER_DAY)
    expect(ninety.currentStartMs).toBe(NOW_MS - 91 * MS_PER_DAY)
    expect(ninety.previousStartMs).toBe(NOW_MS - 182 * MS_PER_DAY)

    const buckets = buildTimeBuckets(ninety)
    expect(buckets).toHaveLength(13)
    expect(buckets.every((bucket) => /^\d{2}-\d{2}$/.test(bucket.label))).toBe(true)
    expect(buckets.every((bucket) => /^\d{4}-\d{2}-\d{2}$/.test(bucket.bucketKey))).toBe(true)
  })

  it('空数据时为每个窗口补齐连续零桶，趋势永不断裂', () => {
    const expectations: ReadonlyArray<[DashboardRange, number]> = [
      ['7d', 7],
      ['30d', 30],
      ['90d', 13],
    ]
    for (const [range, expectedLength] of expectations) {
      const output = buildDashboardOverview(makeSource(range))
      expect(output.trend.points).toHaveLength(expectedLength)
      expect(
        output.trend.points.every((point) => point.operations === 0 && point.logins === 0),
      ).toBe(true)
      expect(output.trend.totalOperations).toBe(0)
      expect(output.trend.totalLogins).toBe(0)
      expect(output.trend.delta).toBe(0)
      expect(() => DashboardOverviewOutputSchema.parse(output)).not.toThrow()
    }
  })

  it('空数据下 KPI、雷达、终端分布与模块排行均落在安全边界', () => {
    const source = makeSource('30d')
    const output = buildDashboardOverview(source)
    const ops = buildDashboardOpsStats(source)
    expect(output.kpis.map((kpi) => kpi.key)).toEqual(['operations', 'loginSuccessRate'])
    expect(output.kpis[0].numericValue).toBe(0)
    expect(output.kpis[1].numericValue).toBe(100)
    expect(ops.asyncHealthKpi.numericValue).toBe(100)
    expect(output.kpis.every((kpi) => kpi.spark.length === 12)).toBe(true)

    expect(ops.healthRadar).toHaveLength(5)
    expect(ops.healthRadar.every((dimension) => dimension.current === 100)).toBe(true)

    expect(output.clientDistribution.total).toBe(0)
    expect(output.clientDistribution.items.every((item) => item.share === 0)).toBe(true)

    expect(output.moduleActivity.total).toBe(0)
    expect(output.moduleActivity.topShare).toBe(0)
    expect(output.moduleActivity.items).toHaveLength(0)

    expect(output.recentActivities).toHaveLength(0)
  })
})

describe('dashboard 纯统计函数', () => {
  it('按关键词识别终端渠道，开放 API 与移动端优先于桌面浏览器', () => {
    expect(classifyLoginChannel('curl/8.0')).toBe('open_api')
    expect(classifyLoginChannel('okhttp/4.12.0')).toBe('open_api')
    expect(
      classifyLoginChannel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1',
      ),
    ).toBe('mobile')
    expect(
      classifyLoginChannel('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile'),
    ).toBe('mobile')
    expect(
      classifyLoginChannel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120 Safari/537.36'),
    ).toBe('desktop_web')
    expect(classifyLoginChannel('CustomBot/1.0')).toBe('other')
    expect(classifyLoginChannel(null)).toBe('other')
  })

  it('终端分布占比按渠道计数且总和不超过 100%', () => {
    const distribution = buildClientDistribution([
      { channel: 'open_api', count: 2 },
      { channel: 'desktop_web', count: 1 },
      { channel: 'mobile', count: 1 },
      { channel: 'other', count: 1 },
    ])
    expect(distribution.total).toBe(5)
    const byKey = new Map(distribution.items.map((item) => [item.key, item]))
    expect(byKey.get('open_api')?.count).toBe(2)
    expect(byKey.get('desktop_web')?.count).toBe(1)
    expect(byKey.get('mobile')?.count).toBe(1)
    expect(byKey.get('other')?.count).toBe(1)
    expect(byKey.get('open_api')?.share).toBe(40)
    expect(distribution.items.every((item) => item.share >= 0 && item.share <= 100)).toBe(true)
  })

  it('模块操作按次数降序取前 5，同次数按资源键稳定排序且占比基于全量总数', () => {
    const activity = buildModuleActivity(
      [
        { resourceType: 'user', count: 6 },
        { resourceType: 'role', count: 4 },
        { resourceType: 'dict', count: 3 },
        { resourceType: 'param', count: 2 },
        { resourceType: 'notice', count: 1 },
        { resourceType: 'import', count: 1 },
      ],
      17,
    )
    expect(activity.total).toBe(17)
    expect(activity.items).toHaveLength(5)
    expect(activity.items.map((item) => item.count)).toEqual([6, 4, 3, 2, 1])
    expect(activity.items.map((item) => item.resourceType)).toEqual([
      'user',
      'role',
      'dict',
      'param',
      'import',
    ])
    expect(activity.topShare).toBe(35.3)
    expect(activity.items.every((item) => item.share >= 0 && item.share <= 100)).toBe(true)
  })

  it('未知资源类型保留原始键，常见类型映射为中文模块名', () => {
    expect(formatModuleLabel('user')).toBe('用户管理')
    expect(formatModuleLabel('webhook_event')).toBe('回调事件')
    expect(formatModuleLabel('custom_pipeline')).toBe('custom_pipeline')
  })

  it('登录成功率无尝试时默认 100，混合结果按比例计算', () => {
    expect(computeLoginSuccessRate(0, 0)).toBe(100)
    expect(computeLoginSuccessRate(4, 3)).toBe(75)
  })

  it('异步健康度合并成功 / 失败计数并处理零基线', () => {
    expect(computeAsyncRate(0, 0)).toEqual({ success: 0, failure: 0, total: 0, rate: 100 })
    const breakdown = computeAsyncRate(3, 2)
    expect(breakdown.success).toBe(3)
    expect(breakdown.failure).toBe(2)
    expect(breakdown.rate).toBe(60)
  })

  it('环比百分比与百分点差值覆盖零基线、全零与负增长', () => {
    expect(computeDeltaPercent(0, 0)).toBe(0)
    expect(computeDeltaPercent(5, 0)).toBe(100)
    expect(computeDeltaPercent(0, 5)).toBe(-100)
    expect(computeDeltaPercent(150, 100)).toBe(50)
    expect(computeDeltaPercent(50, 100)).toBe(-50)
  })

  it('sparkline 恒为 12 个非负点，空序列与全 0 返回全 0', () => {
    expect(buildSparkline([])).toEqual(Array.from({ length: 12 }, () => 0))
    expect(buildSparkline([0, 0, 0])).toEqual(Array.from({ length: 12 }, () => 0))
    const spark = buildSparkline([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
    expect(spark).toHaveLength(12)
    expect(spark.every((value) => value >= 0)).toBe(true)
  })
})

describe('dashboard 聚合拼装、健康雷达与最近动态', () => {
  it('本期与上期聚合行正确拼装趋势、KPI 环比、雷达与占比', () => {
    const window = resolveDashboardWindow(NOW_MS, '7d')
    const source = makeSource('7d', {
      window,
      auditBucketRows: [
        { bucketIndex: -1, count: 4 },
        { bucketIndex: 0, count: 3 },
        { bucketIndex: 6, count: 5 },
      ],
      auditTopModules: [
        { resourceType: 'user', count: 5 },
        { resourceType: 'role', count: 3 },
      ],
      loginBucketRows: [
        { bucketIndex: -1, totalCount: 5, attemptCount: 4, successCount: 2 },
        { bucketIndex: 1, totalCount: 6, attemptCount: 4, successCount: 3 },
        { bucketIndex: 4, totalCount: 2, attemptCount: 0, successCount: 0 },
      ],
      clientChannelRows: [
        { channel: 'desktop_web', count: 5 },
        { channel: 'open_api', count: 3 },
      ],
      activeUsers: {
        currentActiveUsers: 6,
        previousActiveUsers: 3,
        currentBucketUsers: [
          { bucketIndex: 1, count: 4 },
          { bucketIndex: 4, count: 2 },
        ],
      },
      asyncTaskRows: [
        { source: 'webhook', bucketIndex: -1, successCount: 2, failureCount: 2 },
        { source: 'webhook', bucketIndex: 2, successCount: 3, failureCount: 1 },
        { source: 'export', bucketIndex: 3, successCount: 4, failureCount: 0 },
        { source: 'import', bucketIndex: 3, successCount: 1, failureCount: 1 },
      ],
      userCounts: { total: 10, active: 8 },
      noticeReach: { publishedCount: 2, expectedReads: 8, actualReads: 6 },
    })
    const output = buildDashboardAuditStats(source)
    const ops = buildDashboardOpsStats(source)

    expect(() => DashboardAuditStatsOutputSchema.parse(output)).not.toThrow()
    expect(() => DashboardOpsStatsOutputSchema.parse(ops)).not.toThrow()
    expect(output.trend.totalOperations).toBe(8)
    expect(output.trend.totalLogins).toBe(8)
    expect(output.trend.delta).toBe(100)
    expect(output.trend.points[0]?.operations).toBe(3)
    expect(output.trend.points[6]?.operations).toBe(5)
    expect(output.trend.points[1]?.logins).toBe(6)
    expect(output.trend.points[4]?.logins).toBe(2)

    const kpiByKey = new Map(output.kpis.map((kpi) => [kpi.key, kpi]))
    expect(kpiByKey.get('activeUsers')?.numericValue).toBe(6)
    expect(kpiByKey.get('activeUsers')?.delta).toBe(100)
    expect(kpiByKey.get('operations')?.numericValue).toBe(8)
    expect(kpiByKey.get('operations')?.delta).toBe(100)
    expect(kpiByKey.get('loginSuccessRate')?.numericValue).toBe(75)
    expect(kpiByKey.get('loginSuccessRate')?.delta).toBe(25)
    expect(ops.asyncHealthKpi.numericValue).toBe(80)
    expect(ops.asyncHealthKpi.delta).toBe(30)

    const radarByKey = new Map(ops.healthRadar.map((item) => [item.key, item]))
    expect(output.loginSecurity).toEqual({ current: 75, previous: 50 })
    expect(radarByKey.get('webhook_reliability')).toMatchObject({ current: 75, baseline: 50 })
    expect(radarByKey.get('export_stability')?.current).toBe(100)
    expect(radarByKey.get('import_pass_rate')?.current).toBe(50)
    expect(radarByKey.get('account_activation')?.current).toBe(80)
    expect(radarByKey.get('notice_reach')?.current).toBe(75)
  })

  it.each([
    { publishedCount: 0, expectedReads: 0, actualReads: 0 },
    { publishedCount: 2, expectedReads: 0, actualReads: 0 },
  ])('无公告或无接收者时触达率为满分', (noticeReach) => {
    const ops = buildDashboardOpsStats(
      makeSource('7d', { noticeReach, userCounts: { total: 20, active: 10 } }),
    )
    expect(ops.healthRadar.find((dimension) => dimension.key === 'notice_reach')?.current).toBe(100)
  })

  it('运维雷达固定 5 维，极端数据下得分与基线仍钳制在 [0, 100] 整数', () => {
    const window = resolveDashboardWindow(NOW_MS, '30d')
    const ops = buildDashboardOpsStats(
      makeSource('30d', {
        window,
        asyncTaskRows: [
          { source: 'webhook', bucketIndex: 10, successCount: 1, failureCount: 1 },
          { source: 'export', bucketIndex: 10, successCount: 0, failureCount: 1 },
          { source: 'import', bucketIndex: 10, successCount: 0, failureCount: 1 },
        ],
        userCounts: { total: 0, active: 0 },
        noticeReach: { publishedCount: 0, expectedReads: 0, actualReads: 0 },
      }),
    )
    expect(ops.healthRadar).toHaveLength(5)
    for (const dimension of ops.healthRadar) {
      expect(Number.isInteger(dimension.current)).toBe(true)
      expect(Number.isInteger(dimension.baseline)).toBe(true)
      expect(dimension.current).toBeGreaterThanOrEqual(0)
      expect(dimension.current).toBeLessThanOrEqual(100)
      expect(dimension.baseline).toBeGreaterThanOrEqual(0)
      expect(dimension.baseline).toBeLessThanOrEqual(100)
    }
  })

  it('最近动态合并审计、失败登录与公告，按时间倒序截取前 10 条', () => {
    const window = resolveDashboardWindow(NOW_MS, '7d')
    const recentAuditRows = Array.from({ length: 12 }, (_, index) =>
      makeAuditRow(`audit-${index}`, instantAt(window, 0.5 + index * 0.01), 'user'),
    )
    const recentFailedLoginRows = Array.from({ length: 12 }, (_, index) =>
      makeLoginRow(`login-${index}`, instantAt(window, 0.2 + index * 0.01), {
        eventType: 'login_failed',
        status: 'failed',
        failureReason: '密码错误',
      }),
    )
    const recentNotices = Array.from({ length: 12 }, (_, index) =>
      makeNoticeRow(`notice-${index}`, instantAt(window, 0.35 + index * 0.01)),
    )

    const activities = buildRecentActivities(recentAuditRows, recentFailedLoginRows, recentNotices)
    expect(activities).toHaveLength(10)
    const timestamps = activities.map(
      (item) => Temporal.Instant.from(item.createdAt).epochMilliseconds,
    )
    const sorted = [...timestamps].sort((left, right) => right - left)
    expect(timestamps).toEqual(sorted)
    expect(new Set(activities.map((item) => item.id)).size).toBe(10)
  })

  it('完整聚合输出始终满足契约 Schema', () => {
    const window = resolveDashboardWindow(NOW_MS, '90d')
    const output = buildDashboardOverview(
      makeSource('90d', {
        window,
        auditBucketRows: [
          { bucketIndex: -1, count: 1 },
          { bucketIndex: 5, count: 2 },
        ],
        auditTopModules: [
          { resourceType: 'user', count: 1 },
          { resourceType: 'role', count: 1 },
        ],
        loginBucketRows: [
          { bucketIndex: -1, totalCount: 1, attemptCount: 1, successCount: 1 },
          { bucketIndex: 6, totalCount: 2, attemptCount: 2, successCount: 1 },
        ],
        clientChannelRows: [{ channel: 'desktop_web', count: 2 }],
        activeUsers: {
          currentActiveUsers: 2,
          previousActiveUsers: 1,
          currentBucketUsers: [{ bucketIndex: 6, count: 2 }],
        },
        asyncTaskRows: [
          { source: 'webhook', bucketIndex: 7, successCount: 1, failureCount: 0 },
          { source: 'export', bucketIndex: 7, successCount: 1, failureCount: 0 },
          { source: 'import', bucketIndex: 7, successCount: 1, failureCount: 0 },
        ],
        recentAuditRows: [makeAuditRow('a1', instantAt(window, 0.6), 'user')],
        recentFailedLoginRows: [
          makeLoginRow('l2', instantAt(window, 0.63), {
            eventType: 'login_failed',
            status: 'failed',
          }),
        ],
        recentNotices: [makeNoticeRow('n1', instantAt(window, 0.64))],
        userCounts: { total: 10, active: 8 },
        noticeReach: { publishedCount: 2, expectedReads: 8, actualReads: 6 },
      }),
    )
    expect(() => DashboardOverviewOutputSchema.parse(output)).not.toThrow()
    expect(output.clientDistribution.total).toBe(2)
    expect(output.moduleActivity.total).toBe(2)
    expect(output.recentActivities).toHaveLength(3)
  })
})
