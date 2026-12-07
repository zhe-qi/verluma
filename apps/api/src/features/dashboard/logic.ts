import { match } from 'ts-pattern'
import { z } from 'zod'

import {
  DASHBOARD_CLIENT_CHANNEL_KEYS,
  type DashboardActivityItem,
  type DashboardAuditStatsOutput,
  type DashboardClientChannelKey,
  type DashboardClientDistribution,
  type DashboardHealthDimension,
  type DashboardKpi,
  type DashboardModuleActivity,
  type DashboardOpsStatsOutput,
  type DashboardOverviewOutput,
  type DashboardRange,
  type DashboardTrend,
  type DashboardTrendPoint,
  type LoginLogEvent,
  type LoginLogStatus,
  type NoticeType,
  type Permission,
} from '@verluma/contract'
import { isPermission } from '@verluma/contract/permissions'

/** 一天的毫秒数（仅用于纯计算，不读取系统时间）。 */
const MS_PER_DAY = 86_400_000
/** 时间桶标签统一使用上海时区，避免不同部署机器时区导致横轴漂移。 */
const DASHBOARD_ZONE = 'Asia/Shanghai'
/** KPI 微图固定采样点数，契约允许 2~24，这里统一收敛为 12。 */
const SPARKLINE_POINTS = 12
/** 最近动态最多展示条数。 */
export const RECENT_ACTIVITY_LIMIT = 10
/** 活跃模块排行榜最多展示条数。 */
export const MODULE_TOP_LIMIT = 5

/** 各 KPI 卡片标题与底部说明（简体中文展示文案）。 */
const KPI_LABELS = {
  activeUsers: '活跃用户',
  operations: '管理操作',
  loginSuccessRate: '登录成功率',
  asyncHealthRate: '异步任务健康度',
} as const

const KPI_HINTS = {
  activeUsers: '当前周期去重登录用户与在线会话',
  operations: '审计日志记录的管理操作总量',
  loginSuccessRate: '登录成功次数占登录尝试的比例',
  asyncHealthRate: '回调、导出与导入任务的成功占比',
} as const

/** 终端渠道中文名映射，顺序与契约枚举保持一致。 */
const CHANNEL_LABELS: Readonly<Record<DashboardClientChannelKey, string>> = {
  desktop_web: '桌面浏览器',
  mobile: '移动端',
  open_api: '开放 API',
  other: '其他终端',
}

/** 开放 API / 脚本客户端 UA 关键词（优先于浏览器关键词识别，供 SQL 与纯逻辑共用）。 */
export const OPEN_API_KEYWORDS = [
  'curl',
  'axios',
  'node',
  'python',
  'sdk',
  'verluma-cli',
  'postman',
  'okhttp',
] as const
/** 移动端 UA 关键词（供 SQL 与纯逻辑共用）。 */
export const MOBILE_KEYWORDS = ['iphone', 'android', 'mobile', 'ipad'] as const
/** 桌面浏览器 UA 关键词（供 SQL 与纯逻辑共用）。 */
export const DESKTOP_KEYWORDS = ['mozilla', 'chrome', 'safari', 'firefox', 'edge'] as const

/** 常见审计资源类型到业务模块中文名的映射，未命中时保留原始键。 */
const MODULE_LABELS: Readonly<Record<string, string>> = {
  user: '用户管理',
  role: '角色权限',
  department: '组织架构',
  dict: '数据字典',
  dict_type: '数据字典',
  dict_item: '数据字典',
  param: '系统参数',
  notice: '系统公告',
  notification: '站内信',
  resource: '资源文件',
  // #region template:import-export
  export: '数据导出',
  export_job: '数据导出',
  import: '数据导入',
  import_job: '数据导入',
  // #endregion template:import-export
  session: '会话管理',
  passkey: '通行密钥',
  webhook_event: '回调事件',
  ops_cache: '缓存运维',
  audit_log: '审计日志',
  auth: '认证登录',
  permission: '权限策略',
  menu: '菜单配置',
}

/** 统计周期对应的窗口定义：本期与上期共用同一桶跨度。 */
export interface DashboardWindow {
  readonly range: DashboardRange
  readonly nowMs: number
  readonly endMs: number
  readonly currentStartMs: number
  readonly previousStartMs: number
  readonly granularity: 'day' | 'week'
  readonly bucketCount: number
  readonly bucketMs: number
}

/** 单个时间桶：同时携带稳定键、横轴标签与毫秒边界。 */
export interface DashboardTimeBucket {
  readonly bucketKey: string
  readonly label: string
  readonly startMs: number
  readonly endMs: number
}

/** 审计日志按时间桶聚合行（`-1` 表示上期窗口，`0..bucketCount-1` 表示本期时间桶）。 */
export interface AuditBucketCountRow {
  readonly bucketIndex: number
  readonly count: number
}

/** 审计日志按资源模块聚合行（SQL 已按次数降序、资源键升序截取 Top N）。 */
export interface AuditModuleCountRow {
  readonly resourceType: string
  readonly count: number
}

/** 登录日志按时间桶聚合行（`-1` 表示上期窗口，`0..bucketCount-1` 表示本期时间桶）。 */
export interface LoginBucketStatRow {
  readonly bucketIndex: number
  readonly totalCount: number
  readonly attemptCount: number
  readonly successCount: number
}

/** 登录日志按终端渠道聚合行。 */
export interface ClientChannelCountRow {
  readonly channel: DashboardClientChannelKey
  readonly count: number
}

/** 本期时间桶去重活跃用户数行。 */
export interface ActiveUserBucketCountRow {
  readonly bucketIndex: number
  readonly count: number
}

/** 活跃用户跨表去重（登录日志 ∪ 会话表）聚合快照。 */
interface ActiveUsersAggregate {
  readonly currentActiveUsers: number
  readonly previousActiveUsers: number
  readonly currentBucketUsers: readonly ActiveUserBucketCountRow[]
}

/** 异步任务来源标签。 */
export type AsyncTaskSource = 'webhook' | 'export' | 'import'

/** 异步任务按来源与时间桶聚合行（`-1` 表示上期窗口，`0..bucketCount-1` 表示本期时间桶）。 */
export interface AsyncTaskBucketStatRow {
  readonly source: AsyncTaskSource
  readonly bucketIndex: number
  readonly successCount: number
  readonly failureCount: number
}

/** 审计日志近期明细行（仅用于最近动态，带严格 LIMIT）。 */
export interface AuditOperationRow {
  readonly id: string
  readonly actorId: string | null
  readonly actorName: string
  readonly action: string
  readonly resourceType: string
  readonly resourceId: string | null
  readonly occurredAt: Temporal.Instant
}

/** 登录日志近期明细行（仅用于最近动态，带严格 LIMIT）。 */
export interface LoginActivityRow {
  readonly id: string
  readonly userId: string | null
  readonly username: string
  readonly userName: string | null
  readonly eventType: LoginLogEvent
  readonly status: LoginLogStatus
  readonly failureReason: string | null
  readonly ipAddress: string | null
  readonly userAgent: string | null
  readonly occurredAt: Temporal.Instant
}

/** 用户启用情况快照。 */
export interface UserCountSnapshot {
  readonly total: number
  readonly active: number
}

/** 已发布公告精简投影行（带严格 LIMIT）。 */
export interface PublishedNoticeRow {
  readonly id: string
  readonly title: string
  readonly noticeType: NoticeType
  readonly publishedAt: Temporal.Instant | null
  readonly createdAt: Temporal.Instant
}

/** 公告已读触达快照。 */
export interface NoticeReachSnapshot {
  readonly publishedCount: number
  readonly expectedReads: number
  readonly actualReads: number
}

/** 操作与登录统计共用的 SQL 聚合结果。 */
interface DashboardLogStatsSource {
  readonly window: DashboardWindow
  readonly auditBucketRows: readonly AuditBucketCountRow[]
  readonly auditTopModules: readonly AuditModuleCountRow[]
  readonly loginBucketRows: readonly LoginBucketStatRow[]
  readonly clientChannelRows: readonly ClientChannelCountRow[]
  readonly recentAuditRows: readonly AuditOperationRow[]
  readonly recentFailedLoginRows: readonly LoginActivityRow[]
}

interface DashboardOverviewSource extends DashboardLogStatsSource {
  readonly recentNotices: readonly PublishedNoticeRow[]
}

interface DashboardAuditStatsSource extends DashboardLogStatsSource {
  readonly activeUsers: ActiveUsersAggregate
}

interface DashboardOpsStatsSource {
  readonly window: DashboardWindow
  readonly asyncTaskRows: readonly AsyncTaskBucketStatRow[] | null
  readonly userCounts: UserCountSnapshot
  readonly noticeReach: NoticeReachSnapshot | null
}

/** 异步任务健康度拆解结果，供 KPI、雷达与微图共享同一份统计口径。 */
export interface AsyncHealthBreakdown {
  readonly success: number
  readonly failure: number
  readonly total: number
  readonly rate: number
}

/** 保留 1 位小数，避免浮点尾差污染契约数值。 */
function round1(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.round(value * 10) / 10
}

/** 把得分钳制为 `[0, 100]` 的整数。 */
function clampScore(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(100, Math.max(0, Math.round(value)))
}

/** 把占比百分比钳制在 `[0, 100]`。 */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(100, Math.max(0, round1(value)))
}

/** 两位补零，用于 `MM-DD` 标签。 */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 将毫秒时间戳格式化为上海时区下的纯日期。 */
function toShanghaiDate(epochMs: number): Temporal.PlainDate {
  return Temporal.Instant.fromEpochMilliseconds(epochMs)
    .toZonedDateTimeISO(DASHBOARD_ZONE)
    .toPlainDate()
}

/** 归一化非负整数计数，防止非法浮点或负数污染聚合结果。 */
function toSafeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.floor(value)
}

/** 按统计周期解析本期、上期窗口与分桶粒度（纯函数，不读取当前时间）。 */
export function resolveDashboardWindow(nowMs: number, range: DashboardRange): DashboardWindow {
  const endMs = nowMs
  const makeWindow = (bucketCount: number, granularity: 'day' | 'week'): DashboardWindow => {
    const bucketMs = MS_PER_DAY * (granularity === 'week' ? 7 : 1)
    const currentStartMs = endMs - bucketCount * bucketMs
    return {
      range,
      nowMs,
      endMs,
      currentStartMs,
      previousStartMs: currentStartMs - bucketCount * bucketMs,
      granularity,
      bucketCount,
      bucketMs,
    }
  }

  return (
    match(range)
      .with('7d', () => makeWindow(7, 'day'))
      .with('30d', () => makeWindow(30, 'day'))
      // 保留契约键 90d，统计口径为近 13 周（每周 7 天）。
      .with('90d', () => makeWindow(13, 'week'))
      .exhaustive()
  )
}

/** 生成连续完整的时间桶列表，确保空库时前端曲线仍能首尾相连。 */
export function buildTimeBuckets(window: DashboardWindow): DashboardTimeBucket[] {
  const buckets: DashboardTimeBucket[] = []
  for (let index = 0; index < window.bucketCount; index += 1) {
    const startMs = window.currentStartMs + index * window.bucketMs
    const date = toShanghaiDate(startMs)
    buckets.push({
      bucketKey: date.toString(),
      label: `${pad2(date.month)}-${pad2(date.day)}`,
      startMs,
      endMs: startMs + window.bucketMs,
    })
  }
  return buckets
}

/** 将任意长度数值序列采样 / 聚合为固定 12 个非负点，空序列或全 0 时返回全 0。 */
export function buildSparkline(
  values: readonly number[],
  targetLength = SPARKLINE_POINTS,
): number[] {
  const length = Math.max(1, Math.floor(targetLength))
  const sanitized = values.map((value) => (Number.isFinite(value) && value > 0 ? value : 0))
  if (sanitized.every((value) => value === 0)) {
    return Array.from({ length }, () => 0)
  }
  if (sanitized.length === length) {
    return sanitized.map((value) => round1(value))
  }

  const samples: number[] = []
  for (let index = 0; index < length; index += 1) {
    const start = Math.floor((index * sanitized.length) / length)
    const end = Math.max(start + 1, Math.floor(((index + 1) * sanitized.length) / length))
    let sum = 0
    let count = 0
    for (let cursor = start; cursor < end && cursor < sanitized.length; cursor += 1) {
      sum += sanitized[cursor] ?? 0
      count += 1
    }
    samples.push(count > 0 ? round1(sum / count) : 0)
  }
  return samples
}

/** 环比百分比：上期为 0 时，本期也为 0 返回 0，本期大于 0 返回 100。 */
export function computeDeltaPercent(current: number, previous: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) {
    return 0
  }
  if (previous === 0) {
    return current === 0 ? 0 : 100
  }
  return round1(((current - previous) / previous) * 100)
}

/** 百分点差值：用于成功率等“率”指标的环比展示。 */
function computeDeltaPoints(current: number, previous: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) {
    return 0
  }
  return round1(current - previous)
}

/** 按 UA 关键词识别登录终端渠道，优先级：开放 API → 移动端 → 桌面浏览器 → 其他。 */
export function classifyLoginChannel(userAgent: string | null): DashboardClientChannelKey {
  if (userAgent === null) {
    return 'other'
  }
  const normalized = userAgent.toLowerCase()
  if (OPEN_API_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return 'open_api'
  }
  if (MOBILE_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return 'mobile'
  }
  if (DESKTOP_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return 'desktop_web'
  }
  return 'other'
}

/** 把审计资源类型映射为业务模块中文名，未知值原样保留。 */
export function formatModuleLabel(resourceType: string): string {
  return MODULE_LABELS[resourceType] ?? resourceType
}

/** 计算登录成功率（无登录尝试时默认 100）。 */
export function computeLoginSuccessRate(attemptCount: number, successCount: number): number {
  const attempts = toSafeCount(attemptCount)
  if (attempts === 0) {
    return 100
  }
  const successes = Math.min(attempts, toSafeCount(successCount))
  return round1((successes / attempts) * 100)
}

/** 计算异步健康度分值（无已结束任务时默认 100）。 */
export function computeAsyncRate(success: number, failure: number): AsyncHealthBreakdown {
  const safeSuccess = toSafeCount(success)
  const safeFailure = toSafeCount(failure)
  const total = safeSuccess + safeFailure
  return {
    success: safeSuccess,
    failure: safeFailure,
    total,
    rate: total === 0 ? 100 : round1((safeSuccess / total) * 100),
  }
}

/** 由 SQL 按渠道聚合后的计数行拼装终端分布明细（总数 0 时占比全部为 0）。 */
export function buildClientDistribution(
  channelRows: readonly ClientChannelCountRow[],
): DashboardClientDistribution {
  const counts: Record<DashboardClientChannelKey, number> = {
    desktop_web: 0,
    mobile: 0,
    open_api: 0,
    other: 0,
  }
  for (const row of channelRows) {
    counts[row.channel] += toSafeCount(row.count)
  }
  const total = counts.desktop_web + counts.mobile + counts.open_api + counts.other
  return {
    total,
    items: DASHBOARD_CLIENT_CHANNEL_KEYS.map((key) => ({
      key,
      label: CHANNEL_LABELS[key],
      count: counts[key],
      share: total === 0 ? 0 : clampPercent((counts[key] / total) * 100),
    })),
  }
}

/** 由 SQL Top-N 模块聚合行与本期总操作数拼装模块排行，按次数降序、同次数按资源键升序稳定排序。 */
export function buildModuleActivity(
  topModules: readonly AuditModuleCountRow[],
  totalOperations: number,
): DashboardModuleActivity {
  const safeTotal = toSafeCount(totalOperations)
  const merged = new Map<string, number>()
  for (const row of topModules) {
    merged.set(row.resourceType, (merged.get(row.resourceType) ?? 0) + toSafeCount(row.count))
  }
  const sorted = [...merged.entries()].sort((left, right) => {
    const diff = right[1] - left[1]
    return diff !== 0 ? diff : left[0].localeCompare(right[0])
  })
  const items = sorted.slice(0, MODULE_TOP_LIMIT).map(([resourceType, count]) => ({
    resourceType,
    label: formatModuleLabel(resourceType),
    count,
    share: safeTotal === 0 ? 0 : clampPercent((count / safeTotal) * 100),
  }))
  return { total: safeTotal, topShare: items[0]?.share ?? 0, items }
}

/** 将审计分桶聚合行展开为上期总数、本期总数及对齐 `bucketCount` 的补零计数数组。 */
function foldAuditBucketRows(
  bucketCount: number,
  rows: readonly AuditBucketCountRow[],
): {
  readonly previousTotal: number
  readonly currentTotal: number
  readonly currentByBucket: number[]
} {
  let previousTotal = 0
  let currentTotal = 0
  const currentByBucket = Array.from({ length: bucketCount }, () => 0)
  for (const row of rows) {
    const safeCount = toSafeCount(row.count)
    if (row.bucketIndex === -1) {
      previousTotal += safeCount
      continue
    }
    if (row.bucketIndex >= 0 && row.bucketIndex < bucketCount) {
      currentByBucket[row.bucketIndex] = (currentByBucket[row.bucketIndex] ?? 0) + safeCount
      currentTotal += safeCount
    }
  }
  return { previousTotal, currentTotal, currentByBucket }
}

/** 将登录分桶聚合行展开为本期/上期尝试数、成功数、总登录次数及逐桶成功率序列。 */
function foldLoginBucketRows(
  bucketCount: number,
  rows: readonly LoginBucketStatRow[],
): {
  readonly previousAttemptCount: number
  readonly previousSuccessCount: number
  readonly currentTotalLogins: number
  readonly currentAttemptCount: number
  readonly currentSuccessCount: number
  readonly loginsByBucket: number[]
  readonly loginRateByBucket: number[]
} {
  let previousAttemptCount = 0
  let previousSuccessCount = 0
  let currentTotalLogins = 0
  let currentAttemptCount = 0
  let currentSuccessCount = 0
  const loginsByBucket = Array.from({ length: bucketCount }, () => 0)
  const attemptsByBucket = Array.from({ length: bucketCount }, () => 0)
  const successesByBucket = Array.from({ length: bucketCount }, () => 0)

  for (const row of rows) {
    const total = toSafeCount(row.totalCount)
    const attempts = toSafeCount(row.attemptCount)
    const successes = Math.min(attempts, toSafeCount(row.successCount))
    if (row.bucketIndex === -1) {
      previousAttemptCount += attempts
      previousSuccessCount += successes
      continue
    }
    if (row.bucketIndex >= 0 && row.bucketIndex < bucketCount) {
      loginsByBucket[row.bucketIndex] = (loginsByBucket[row.bucketIndex] ?? 0) + total
      attemptsByBucket[row.bucketIndex] = (attemptsByBucket[row.bucketIndex] ?? 0) + attempts
      successesByBucket[row.bucketIndex] = (successesByBucket[row.bucketIndex] ?? 0) + successes
      currentTotalLogins += total
      currentAttemptCount += attempts
      currentSuccessCount += successes
    }
  }

  const loginRateByBucket = loginsByBucket.map((_, index) =>
    computeLoginSuccessRate(attemptsByBucket[index] ?? 0, successesByBucket[index] ?? 0),
  )

  return {
    previousAttemptCount,
    previousSuccessCount,
    currentTotalLogins,
    currentAttemptCount,
    currentSuccessCount,
    loginsByBucket,
    loginRateByBucket,
  }
}

/** 将本期时间桶去重活跃用户数展开为补零数组。 */
function foldActiveUserBucketRows(
  bucketCount: number,
  rows: readonly ActiveUserBucketCountRow[],
): number[] {
  const counts = Array.from({ length: bucketCount }, () => 0)
  for (const row of rows) {
    if (row.bucketIndex >= 0 && row.bucketIndex < bucketCount) {
      counts[row.bucketIndex] = (counts[row.bucketIndex] ?? 0) + toSafeCount(row.count)
    }
  }
  return counts
}

const ASYNC_TASK_SOURCES = ['webhook', 'export', 'import'] as const

function emptyAsyncTaskTotals() {
  return {
    webhook: { success: 0, failure: 0 },
    export: { success: 0, failure: 0 },
    import: { success: 0, failure: 0 },
  }
}

function summarizeAsyncTasks(totals: ReturnType<typeof emptyAsyncTaskTotals>) {
  const success = ASYNC_TASK_SOURCES.reduce((sum, source) => sum + totals[source].success, 0)
  const failure = ASYNC_TASK_SOURCES.reduce((sum, source) => sum + totals[source].failure, 0)
  return computeAsyncRate(success, failure)
}

/** 汇总本期与上期各来源任务，以及本期逐桶健康率。 */
function foldAsyncTaskBucketRows(bucketCount: number, rows: readonly AsyncTaskBucketStatRow[]) {
  const currentBySource = emptyAsyncTaskTotals()
  const previousBySource = emptyAsyncTaskTotals()
  const bucketSuccess = Array.from({ length: bucketCount }, () => 0)
  const bucketFailure = Array.from({ length: bucketCount }, () => 0)

  for (const row of rows) {
    const success = toSafeCount(row.successCount)
    const failure = toSafeCount(row.failureCount)
    if (row.bucketIndex === -1) {
      previousBySource[row.source].success += success
      previousBySource[row.source].failure += failure
      continue
    }
    if (row.bucketIndex >= 0 && row.bucketIndex < bucketCount) {
      currentBySource[row.source].success += success
      currentBySource[row.source].failure += failure
      bucketSuccess[row.bucketIndex] = (bucketSuccess[row.bucketIndex] ?? 0) + success
      bucketFailure[row.bucketIndex] = (bucketFailure[row.bucketIndex] ?? 0) + failure
    }
  }

  return {
    currentTotal: summarizeAsyncTasks(currentBySource),
    previousTotal: summarizeAsyncTasks(previousBySource),
    currentBySource,
    previousBySource,
    rateByBucket: bucketSuccess.map(
      (success, index) => computeAsyncRate(success, bucketFailure[index] ?? 0).rate,
    ),
  }
}

/** 生成趋势序列与环比信息。 */
function buildTrend(
  window: DashboardWindow,
  buckets: readonly DashboardTimeBucket[],
  operationCounts: readonly number[],
  loginCounts: readonly number[],
  totalOperations: number,
  totalLogins: number,
  previousOperationCount: number,
): DashboardTrend {
  const points: DashboardTrendPoint[] = buckets.map((bucket, index) => ({
    bucketKey: bucket.bucketKey,
    label: bucket.label,
    operations: operationCounts[index] ?? 0,
    logins: loginCounts[index] ?? 0,
  }))
  const footnote =
    window.granularity === 'week'
      ? `按周聚合最近 ${window.bucketCount} 周`
      : `按日聚合最近 ${window.bucketCount} 天`
  return {
    totalOperations,
    totalLogins,
    delta: computeDeltaPercent(totalOperations, previousOperationCount),
    granularity: window.granularity,
    footnote,
    points,
  }
}

function buildKpi<Key extends DashboardKpi['key']>(
  key: Key,
  current: number,
  previous: number,
  byBucket: readonly number[],
): DashboardKpi & { key: Key } {
  const isRate = key === 'loginSuccessRate' || key === 'asyncHealthRate'
  return {
    key,
    label: KPI_LABELS[key],
    value: isRate ? `${current.toFixed(1)}%` : String(current),
    numericValue: current,
    delta: isRate ? computeDeltaPoints(current, previous) : computeDeltaPercent(current, previous),
    deltaUnit: isRate ? 'points' : 'percent',
    hint: KPI_HINTS[key],
    spark: buildSparkline(byBucket),
  }
}

const ASYNC_HEALTH_DIMENSIONS = {
  webhook: { key: 'webhook_reliability', axis: '回调成功率' },
  export: { key: 'export_stability', axis: '导出稳定性' },
  import: { key: 'import_pass_rate', axis: '导入通过率' },
} as const

function computeNoticeReachRate(noticeReach: NoticeReachSnapshot | null) {
  if (!noticeReach) {
    return 0
  }
  if (noticeReach.publishedCount === 0 || noticeReach.expectedReads === 0) {
    return 100
  }
  return round1(Math.min(100, (noticeReach.actualReads / noticeReach.expectedReads) * 100))
}

/** 异步任务用真实上期得分，账号启用和公告触达使用治理目标。 */
function buildHealthRadar(
  asyncStats: ReturnType<typeof foldAsyncTaskBucketRows>,
  userCounts: UserCountSnapshot,
  noticeReach: NoticeReachSnapshot | null,
  hasAsyncMetrics: boolean,
): DashboardHealthDimension[] {
  const activationRate =
    userCounts.total === 0 ? 100 : round1((userCounts.active / userCounts.total) * 100)

  return [
    ...ASYNC_TASK_SOURCES.map((source) => {
      const current = asyncStats.currentBySource[source]
      const previous = asyncStats.previousBySource[source]
      return {
        ...ASYNC_HEALTH_DIMENSIONS[source],
        current: hasAsyncMetrics
          ? clampScore(computeAsyncRate(current.success, current.failure).rate)
          : 0,
        baseline: hasAsyncMetrics
          ? clampScore(computeAsyncRate(previous.success, previous.failure).rate)
          : 0,
      }
    }),
    {
      key: 'account_activation',
      axis: '账号启用率',
      current: clampScore(activationRate),
      baseline: 95,
    },
    {
      key: 'notice_reach',
      axis: '通知触达率',
      current: clampScore(computeNoticeReachRate(noticeReach)),
      baseline: 85,
    },
  ]
}

/** 截断文本到指定长度，避免超出契约字段上限。 */
function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

/** 审计日志 → 最近动态条目。 */
function buildAuditActivity(row: AuditOperationRow) {
  const moduleLabel = formatModuleLabel(row.resourceType)
  return {
    id: `audit-${row.id}`,
    kind: 'audit',
    title: truncate(`${row.actorName} 执行了${moduleLabel}操作`, 128),
    description: truncate(`${moduleLabel} · ${row.action}`, 256),
    actorName: truncate(row.actorName, 100),
    createdAt: row.occurredAt.toString(),
    actionPath: '/system/audit-logs',
  } satisfies DashboardActivityItem
}

/** 失败登录日志 → 最近动态条目。 */
function buildFailedLoginActivity(row: LoginActivityRow) {
  const actorName = row.userName ?? row.username
  return {
    id: `login-${row.id}`,
    kind: 'security_login',
    title: truncate(`异常登录：${row.username}`, 128),
    description: truncate(
      `${row.failureReason ?? '登录失败'}，来源 IP ${row.ipAddress ?? '未知'}`,
      256,
    ),
    actorName: truncate(actorName, 100),
    createdAt: row.occurredAt.toString(),
    actionPath: '/system/audit-logs',
  } satisfies DashboardActivityItem
}

/** 已发布公告 → 最近动态条目。 */
function buildNoticeActivity(row: PublishedNoticeRow) {
  const occurredAt = row.publishedAt ?? row.createdAt
  return {
    id: `notice-${row.id}`,
    kind: 'notice',
    title: truncate(`公告发布：${row.title}`, 128),
    description: truncate(`${row.noticeType === 'security' ? '安全公告' : '公告'}已发布`, 256),
    actorName: '系统公告',
    createdAt: occurredAt.toString(),
    actionPath: '/system/notices',
  } satisfies DashboardActivityItem
}

/** 合并最近审计、失败登录与已发布公告，按发生时间倒序截取前 10 条。 */
export function buildRecentActivities(
  recentAuditRows: readonly AuditOperationRow[],
  recentFailedLoginRows: readonly LoginActivityRow[],
  recentNotices: readonly PublishedNoticeRow[],
): DashboardActivityItem[] {
  return takeRecentActivities([
    ...recentAuditRows.map(buildAuditActivity),
    ...recentFailedLoginRows.map(buildFailedLoginActivity),
    ...recentNotices.map(buildNoticeActivity),
  ])
}

function takeRecentActivities<Item extends DashboardActivityItem>(activities: Item[]): Item[] {
  return activities
    .sort(
      (left, right) =>
        Temporal.Instant.compare(right.createdAt, left.createdAt) ||
        left.id.localeCompare(right.id),
    )
    .slice(0, RECENT_ACTIVITY_LIMIT)
}

function dashboardSnapshot(window: DashboardWindow) {
  return {
    range: window.range,
    generatedAt: Temporal.Instant.fromEpochMilliseconds(window.nowMs).toString(),
  }
}

function buildLogStats(source: DashboardLogStatsSource) {
  const { window } = source
  const auditStats = foldAuditBucketRows(window.bucketCount, source.auditBucketRows)
  const loginStats = foldLoginBucketRows(window.bucketCount, source.loginBucketRows)
  const currentLoginRate = computeLoginSuccessRate(
    loginStats.currentAttemptCount,
    loginStats.currentSuccessCount,
  )
  const previousLoginRate = computeLoginSuccessRate(
    loginStats.previousAttemptCount,
    loginStats.previousSuccessCount,
  )

  return {
    output: {
      ...dashboardSnapshot(window),
      trend: buildTrend(
        window,
        buildTimeBuckets(window),
        auditStats.currentByBucket,
        loginStats.loginsByBucket,
        auditStats.currentTotal,
        loginStats.currentTotalLogins,
        auditStats.previousTotal,
      ),
      clientDistribution: buildClientDistribution(source.clientChannelRows),
      moduleActivity: buildModuleActivity(source.auditTopModules, auditStats.currentTotal),
    },
    kpis: [
      buildKpi(
        'operations',
        auditStats.currentTotal,
        auditStats.previousTotal,
        auditStats.currentByBucket,
      ),
      buildKpi(
        'loginSuccessRate',
        currentLoginRate,
        previousLoginRate,
        loginStats.loginRateByBucket,
      ),
    ] as const,
    loginSecurity: {
      current: clampScore(currentLoginRate),
      previous: clampScore(previousLoginRate),
    },
  }
}

export function buildDashboardOverview(source: DashboardOverviewSource): DashboardOverviewOutput {
  const { output, kpis } = buildLogStats(source)
  return {
    ...output,
    kpis: [...kpis],
    recentActivities: buildRecentActivities(
      source.recentAuditRows,
      source.recentFailedLoginRows,
      source.recentNotices,
    ),
  }
}

export function buildDashboardAuditStats(
  source: DashboardAuditStatsSource,
): DashboardAuditStatsOutput {
  const { output, kpis, loginSecurity } = buildLogStats(source)
  const { activeUsers, window } = source
  const activeUserKpi = buildKpi(
    'activeUsers',
    toSafeCount(activeUsers.currentActiveUsers),
    toSafeCount(activeUsers.previousActiveUsers),
    foldActiveUserBucketRows(window.bucketCount, activeUsers.currentBucketUsers),
  )
  return {
    ...output,
    kpis: [activeUserKpi, ...kpis],
    recentActivities: takeRecentActivities([
      ...source.recentAuditRows.map(buildAuditActivity),
      ...source.recentFailedLoginRows.map(buildFailedLoginActivity),
    ]),
    loginSecurity,
  }
}

export function buildDashboardOpsStats(source: DashboardOpsStatsSource): DashboardOpsStatsOutput {
  const hasAsyncMetrics = source.asyncTaskRows !== null
  const asyncStats = foldAsyncTaskBucketRows(source.window.bucketCount, source.asyncTaskRows ?? [])
  return {
    ...dashboardSnapshot(source.window),
    asyncHealthKpi: buildKpi(
      'asyncHealthRate',
      hasAsyncMetrics ? asyncStats.currentTotal.rate : 0,
      hasAsyncMetrics ? asyncStats.previousTotal.rate : 0,
      hasAsyncMetrics ? asyncStats.rateByBucket : [],
    ),
    healthRadar: buildHealthRadar(
      asyncStats,
      source.userCounts,
      source.noticeReach,
      hasAsyncMetrics,
    ),
  }
}

export const AI_ORG_METRICS = {
  users_by_status: {
    requiredPermissions: ['user:read'],
    countUnit: '去重用户数',
    label: '按状态统计用户',
  },
  users_by_department: {
    requiredPermissions: ['user:read', ...['department:read'].filter(isPermission)],
    countUnit: '按部门去重用户数（Top 50）',
    label: '按部门统计用户',
  },
  users_by_role: {
    requiredPermissions: ['user:read', 'role:read'],
    countUnit: '每角色去重用户数',
    label: '按角色统计用户',
  },
  audit_by_action: {
    requiredPermissions: ['audit:read'],
    countUnit: '操作审计事件数（Top 50）',
    label: '按动作统计审计日志',
  },
} as const satisfies Record<
  string,
  { requiredPermissions: readonly Permission[]; countUnit: string; label: string }
>

export const AiOrgMetricSchema = z.keyof(z.object(AI_ORG_METRICS))
export type AiOrgMetric = z.infer<typeof AiOrgMetricSchema>

export function allowedOrgMetrics(allowed: ReadonlySet<Permission>): AiOrgMetric[] {
  return AiOrgMetricSchema.options.filter(
    (metric) =>
      (metric !== 'users_by_department' || isPermission('department:read')) &&
      AI_ORG_METRICS[metric].requiredPermissions.every((p) => allowed.has(p)),
  )
}

export const AiOrgMetricRangeSchema = z.enum(['7d', '30d', '90d']).default('30d')
