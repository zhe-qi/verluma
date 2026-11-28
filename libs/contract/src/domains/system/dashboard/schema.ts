import { z } from 'zod'

import { IsoDateTimeSchema, NonEmptyStringSchema } from '#core/primitives'

/** 概览看板支持的统计周期 */
export const DASHBOARD_RANGES = ['7d', '30d', '90d'] as const
export const DashboardRangeSchema = z
  .enum(DASHBOARD_RANGES)
  .meta({ description: '概览看板统计周期（7d / 30d / 90d）' })
export type DashboardRange = z.infer<typeof DashboardRangeSchema>

export const DASHBOARD_KPI_KEYS = [
  'activeUsers',
  'operations',
  'loginSuccessRate',
  'asyncHealthRate',
] as const
export const DashboardKpiKeySchema = z
  .enum(DASHBOARD_KPI_KEYS)
  .meta({ description: '概览看板核心 KPI 指标键' })
export type DashboardKpiKey = z.infer<typeof DashboardKpiKeySchema>

export const DASHBOARD_CLIENT_CHANNEL_KEYS = ['desktop_web', 'mobile', 'open_api', 'other'] as const
export const DashboardClientChannelKeySchema = z
  .enum(DASHBOARD_CLIENT_CHANNEL_KEYS)
  .meta({ description: '登录客户端渠道分类键' })
export type DashboardClientChannelKey = z.infer<typeof DashboardClientChannelKeySchema>

export const DASHBOARD_ACTIVITY_KINDS = ['audit', 'security_login', 'notice'] as const
export const DashboardActivityKindSchema = z
  .enum(DASHBOARD_ACTIVITY_KINDS)
  .meta({ description: '最近系统动态事件类型' })
export type DashboardActivityKind = z.infer<typeof DashboardActivityKindSchema>

export const DashboardOverviewInputSchema = z.object({
  range: DashboardRangeSchema.default('30d').meta({
    description: '统计时间区间（7d / 30d / 90d，默认 30d）',
  }),
})
export type DashboardOverviewInput = z.infer<typeof DashboardOverviewInputSchema>

export const DashboardKpiSchema = z.object({
  key: DashboardKpiKeySchema,
  label: NonEmptyStringSchema.max(64).meta({ description: 'KPI 卡片标题' }),
  value: NonEmptyStringSchema.max(64).meta({ description: '格式化展示值' }),
  numericValue: z.number().meta({ description: '原始数值指标' }),
  delta: z.number().meta({ description: '较上周期环比变化（百分比或百分点）' }),
  deltaUnit: z.enum(['percent', 'points']).meta({ description: '环比单位（percent / points）' }),
  hint: NonEmptyStringSchema.max(128).meta({ description: '卡片底部补充说明' }),
  spark: z.array(z.number()).min(2).max(24).meta({ description: '近 12 个时间桶的真实走势序列' }),
})
export type DashboardKpi = z.infer<typeof DashboardKpiSchema>

export const DashboardTrendPointSchema = z.object({
  bucketKey: NonEmptyStringSchema.max(32).meta({ description: '时间桶稳定标识（YYYY-MM-DD）' }),
  label: NonEmptyStringSchema.max(32).meta({ description: '横轴展示标签' }),
  operations: z.int().min(0).meta({ description: '管理操作量（audit_logs 计数）' }),
  logins: z.int().min(0).meta({ description: '登录次数（login_logs 计数）' }),
})
export type DashboardTrendPoint = z.infer<typeof DashboardTrendPointSchema>

export const DashboardTrendSchema = z.object({
  totalOperations: z.int().min(0).meta({ description: '本期累计管理操作量' }),
  totalLogins: z.int().min(0).meta({ description: '本期累计登录次数' }),
  delta: z.number().meta({ description: '管理操作量较上周期环比变化百分比' }),
  granularity: z.enum(['day', 'week']).meta({ description: '时间桶聚合粒度（day / week）' }),
  footnote: NonEmptyStringSchema.max(64).meta({ description: '图表页脚说明' }),
  points: z.array(DashboardTrendPointSchema).meta({ description: '补齐零值后的趋势序列' }),
})
export type DashboardTrend = z.infer<typeof DashboardTrendSchema>

export const DashboardClientChannelSchema = z.object({
  key: DashboardClientChannelKeySchema,
  label: NonEmptyStringSchema.max(32).meta({ description: '渠道中文名' }),
  count: z.int().min(0).meta({ description: '本期命中次数' }),
  share: z.number().min(0).max(100).meta({ description: '占比百分比（0~100）' }),
})
export type DashboardClientChannel = z.infer<typeof DashboardClientChannelSchema>

export const DashboardClientDistributionSchema = z.object({
  total: z.int().min(0).meta({ description: '本期登录总次数' }),
  items: z.array(DashboardClientChannelSchema).meta({ description: '按终端渠道聚合明细' }),
})
export type DashboardClientDistribution = z.infer<typeof DashboardClientDistributionSchema>

export const DashboardModuleActivityItemSchema = z.object({
  resourceType: NonEmptyStringSchema.max(64).meta({ description: '审计日志资源类型键' }),
  label: NonEmptyStringSchema.max(64).meta({ description: '业务模块中文名' }),
  count: z.int().min(0).meta({ description: '本期操作次数' }),
  share: z.number().min(0).max(100).meta({ description: '占总操作量百分比（0~100）' }),
})
export type DashboardModuleActivityItem = z.infer<typeof DashboardModuleActivityItemSchema>

export const DashboardModuleActivitySchema = z.object({
  total: z.int().min(0).meta({ description: '本期全部模块操作总次数' }),
  topShare: z.number().min(0).max(100).meta({ description: 'Top 1 模块占比百分比' }),
  items: z.array(DashboardModuleActivityItemSchema).max(5).meta({ description: '活跃模块 Top 5' }),
})
export type DashboardModuleActivity = z.infer<typeof DashboardModuleActivitySchema>

export const DashboardHealthDimensionSchema = z.object({
  key: NonEmptyStringSchema.max(32).meta({ description: '健康维度稳定键' }),
  axis: NonEmptyStringSchema.max(32).meta({ description: '雷达图轴标签' }),
  current: z.number().min(0).max(100).meta({ description: '本期健康得分（0~100）' }),
  baseline: z.number().min(0).max(100).meta({ description: '上期得分或治理目标（0~100）' }),
})
export type DashboardHealthDimension = z.infer<typeof DashboardHealthDimensionSchema>

export const DashboardActivityItemSchema = z.object({
  id: NonEmptyStringSchema.max(128).meta({ description: '动态条目标识' }),
  kind: DashboardActivityKindSchema,
  title: NonEmptyStringSchema.max(128).meta({ description: '动态标题' }),
  description: z.string().max(256).meta({ description: '动态摘要说明' }),
  actorName: NonEmptyStringSchema.max(100).meta({ description: '关联操作人或来源名' }),
  createdAt: IsoDateTimeSchema.meta({ description: '发生时间（UTC）' }),
  actionPath: z.string().max(128).nullable().meta({ description: '管理台跳转路由路径' }),
})
export type DashboardActivityItem = z.infer<typeof DashboardActivityItemSchema>

const dashboardSnapshotShape = {
  range: DashboardRangeSchema,
  generatedAt: IsoDateTimeSchema.meta({ description: '统计快照生成时间（UTC）' }),
}

const dashboardLogStatsShape = {
  ...dashboardSnapshotShape,
  trend: DashboardTrendSchema,
  clientDistribution: DashboardClientDistributionSchema,
  moduleActivity: DashboardModuleActivitySchema,
}

const dashboardLogActivitySchema = DashboardActivityItemSchema.extend({
  kind: z.enum(['audit', 'security_login']),
})

const personalKpiSchemas = [
  DashboardKpiSchema.extend({ key: z.literal('operations') }),
  DashboardKpiSchema.extend({ key: z.literal('loginSuccessRate') }),
] as const

export const DashboardOverviewOutputSchema = z.object({
  ...dashboardLogStatsShape,
  kpis: z.tuple(personalKpiSchemas),
  recentActivities: z
    .array(DashboardActivityItemSchema)
    .max(10)
    .meta({ description: '本人操作、异常登录与本人可见公告' }),
})
export type DashboardOverviewOutput = z.infer<typeof DashboardOverviewOutputSchema>

export const DashboardAuditStatsOutputSchema = z.object({
  ...dashboardLogStatsShape,
  kpis: z.tuple([
    DashboardKpiSchema.extend({ key: z.literal('activeUsers') }),
    ...personalKpiSchemas,
  ]),
  recentActivities: z
    .array(dashboardLogActivitySchema)
    .max(10)
    .meta({ description: '数据范围内的最近操作与异常登录' }),
  loginSecurity: z.object({
    current: z.number().min(0).max(100).meta({ description: '本期登录安全得分' }),
    previous: z.number().min(0).max(100).meta({ description: '上期登录安全得分' }),
  }),
})
export type DashboardAuditStatsOutput = z.infer<typeof DashboardAuditStatsOutputSchema>

export const DashboardOpsStatsOutputSchema = z.object({
  ...dashboardSnapshotShape,
  asyncHealthKpi: DashboardKpiSchema.extend({ key: z.literal('asyncHealthRate') }),
  healthRadar: z
    .array(DashboardHealthDimensionSchema)
    .length(5)
    .meta({ description: '平台治理健康雷达维度（0~100 分）' }),
})
export type DashboardOpsStatsOutput = z.infer<typeof DashboardOpsStatsOutputSchema>
