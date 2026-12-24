import { Card } from '@/components/ui/card'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { useTheme } from '@/context/theme-provider'
import { formatCount } from '@/features/dashboard/dashboard-format'
import { DeltaBadge } from '@/features/dashboard/delta-badge'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Inbox } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  XAxis,
  YAxis,
} from 'recharts'

import type {
  DashboardClientChannelKey,
  DashboardClientDistribution,
  DashboardHealthDimension,
  DashboardTrend,
} from '@verluma/contract'

/** 操作与当前值使用主序列色，登录与基线使用虚线辅助区分。 */
const PRIMARY_TONE = 'var(--chart-1)'
const SECONDARY_TONE = 'var(--chart-4)'
const CHANNEL_TONES = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
] as const

const TREND_CONFIG = {
  operations: { label: m.dashboard_operations(), color: PRIMARY_TONE },
  logins: { label: m.dashboard_logins(), color: SECONDARY_TONE },
} satisfies ChartConfig

const RADAR_CONFIG = {
  current: { label: m.dashboard_current(), color: PRIMARY_TONE },
  baseline: { label: m.dashboard_baseline(), color: SECONDARY_TONE },
} satisfies ChartConfig

const CHANNEL_LABELS = {
  desktop_web: m.dashboard_channel_desktop,
  mobile: m.dashboard_channel_mobile,
  open_api: m.dashboard_channel_api,
  other: m.dashboard_channel_other,
} satisfies Record<DashboardClientChannelKey, () => string>

const RADAR_AXIS_LABELS = new Map<string, () => string>([
  ['login_security', m.dashboard_login_security],
  ['webhook_reliability', m.dashboard_axis_webhook],
  ['export_stability', m.dashboard_axis_export],
  ['import_pass_rate', m.dashboard_axis_import],
  ['account_activation', m.dashboard_axis_account_activation],
  ['notice_reach', m.dashboard_axis_notice_reach],
])

function channelColor(index: number): string {
  return CHANNEL_TONES[index] ?? CHANNEL_TONES[0]
}

/** 精致空态：统一图标 + 主副文案，供三张图表复用。 */
function ChartEmpty({
  className,
  title,
  description,
}: {
  readonly className?: string
  readonly title: string
  readonly description: string
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-1.5 px-6 text-center',
        className,
      )}
    >
      <span className="bg-muted text-muted-foreground flex size-10 items-center justify-center rounded-full">
        <Inbox className="size-4" />
      </span>
      <p className="text-xs font-medium">{title}</p>
      <p className="text-muted-foreground text-[0.6875rem]">{description}</p>
    </div>
  )
}

const SPARK_CONFIG = {
  value: { color: 'var(--chart-1)' },
} satisfies ChartConfig

/** 12 点 Recharts 面积微图：无坐标轴、无交互，仅承担形状走势表达。 */
export function KpiSparkline({ values }: { readonly values: readonly number[] }) {
  const gradientId = `spark-${useId().replace(/:/g, '')}`
  const points = values.map((value, index) => ({ index, value }))

  return (
    <ChartContainer config={SPARK_CONFIG} className="aspect-auto h-4 w-full @[15rem]/kpi:h-9">
      <AreaChart data={points} margin={{ top: 2, right: 0, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--chart-1)" stopOpacity={0.18} />
            <stop offset="100%" stopColor="var(--chart-1)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <Area
          type="monotone"
          dataKey="value"
          stroke="var(--chart-1)"
          strokeWidth={2}
          fill={`url(#${gradientId})`}
          dot={false}
          isAnimationActive={false}
        />
      </AreaChart>
    </ChartContainer>
  )
}

/** 左侧主图：系统操作与登录次数双序列面积趋势。 */
export function TrendCard({
  trend,
  scoped,
  rangePicker,
}: {
  readonly trend: DashboardTrend
  readonly rangePicker?: ReactNode
  readonly scoped: boolean
}) {
  const { accessibility } = useTheme()
  const isAnimationActive = accessibility['reduced-motion'] ? false : 'auto'
  const gradient = useId().replace(/:/g, '')
  const hasData = trend.points.some((point) => point.operations > 0 || point.logins > 0)

  return (
    <Card className="border-border flex h-full flex-col gap-0 overflow-hidden py-0 shadow-none">
      <div className="flex flex-wrap items-start justify-between gap-2 px-3.5 pt-4 @[36rem]/dashboard:gap-3 @[36rem]/dashboard:px-5 @[36rem]/dashboard:pt-5">
        <div className="min-w-0 flex-1 basis-24">
          <p className="text-muted-foreground text-[0.6875rem] font-semibold tracking-[0.08em] uppercase">
            {scoped ? m.dashboard_scoped_trend() : m.dashboard_personal_trend()}
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <p className="max-w-full text-[2.125rem] leading-none font-bold tracking-tight wrap-anywhere tabular-nums">
              {formatCount(trend.totalOperations)}
            </p>
            <DeltaBadge delta={trend.delta} unit="percent" />
          </div>
        </div>
        {rangePicker}
      </div>

      <div className="flex flex-1 flex-col px-2 pt-3">
        {hasData ? (
          <ChartContainer config={TREND_CONFIG} className="aspect-auto h-44 w-full sm:h-[248px]">
            <AreaChart data={[...trend.points]} margin={{ left: 8, right: 12, top: 8, bottom: 0 }}>
              <defs>
                <linearGradient id={`dashboard-operations-${gradient}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={PRIMARY_TONE} stopOpacity={0.22} />
                  <stop offset="100%" stopColor={PRIMARY_TONE} stopOpacity={0} />
                </linearGradient>
                <linearGradient id={`dashboard-logins-${gradient}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={SECONDARY_TONE} stopOpacity={0.14} />
                  <stop offset="100%" stopColor={SECONDARY_TONE} stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={10} />
              <YAxis
                tickLine={false}
                axisLine={false}
                width={40}
                tickFormatter={(value: number) =>
                  value >= 1000 ? `${(value / 1000).toFixed(1)}k` : `${value}`
                }
              />
              <ChartTooltip
                cursor={false}
                content={<ChartTooltipContent indicator="line" />}
                isAnimationActive={isAnimationActive}
              />
              <Area
                type="monotone"
                isAnimationActive={isAnimationActive}
                dataKey="logins"
                stroke={SECONDARY_TONE}
                strokeWidth={1.5}
                strokeDasharray="4 4"
                fill={`url(#dashboard-logins-${gradient})`}
              />
              <Area
                type="monotone"
                isAnimationActive={isAnimationActive}
                dataKey="operations"
                stroke={PRIMARY_TONE}
                strokeWidth={2}
                fill={`url(#dashboard-operations-${gradient})`}
              />
            </AreaChart>
          </ChartContainer>
        ) : (
          <ChartEmpty
            className="h-44 sm:h-[248px]"
            title={m.dashboard_trend_empty()}
            description={m.dashboard_trend_empty_description()}
          />
        )}

        <div className="border-border text-muted-foreground mt-auto flex flex-wrap items-center justify-between gap-3 border-t px-3 py-3 text-[0.6875rem]">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="border-chart-1 w-4 border-t-2" />
              {m.dashboard_operations()}
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="border-chart-4 w-4 border-t-2 border-dashed" />
              {m.dashboard_logins()}
            </span>
          </div>
          <span className="tabular-nums">
            {trend.granularity === 'week'
              ? m.dashboard_trend_weekly_buckets({ count: trend.points.length })
              : m.dashboard_trend_daily_buckets({ count: trend.points.length })}
          </span>
        </div>
      </div>
    </Card>
  )
}

/** 右侧甜甜圈：登录终端渠道分布与中心总量。 */
export function ClientDistributionCard({
  distribution,
}: {
  readonly distribution: DashboardClientDistribution
}) {
  const { accessibility } = useTheme()
  const isAnimationActive = accessibility['reduced-motion'] ? false : 'auto'
  const hasData = distribution.total > 0
  const channelConfig = distribution.items.reduce<ChartConfig>((acc, item, index) => {
    acc[item.key] = { label: CHANNEL_LABELS[item.key](), color: channelColor(index) }
    return acc
  }, {})

  return (
    <Card className="border-border @container/distribution flex h-full flex-col gap-0 overflow-hidden py-0 shadow-none">
      <div className="px-5 pt-5">
        <p className="text-muted-foreground text-[0.6875rem] font-semibold tracking-[0.08em] uppercase">
          {m.dashboard_client_distribution()}
        </p>
        <p className="text-muted-foreground mt-1.5 text-[0.71875rem]">
          {m.dashboard_client_description()}
        </p>
      </div>

      <div className="flex flex-1 flex-col px-5 pt-4 pb-5">
        {hasData ? (
          <div className="flex flex-1 flex-col gap-5 @[30rem]/distribution:flex-row @[30rem]/distribution:items-center">
            <div className="relative mx-auto aspect-square w-full max-w-[196px]">
              <ChartContainer config={channelConfig} className="aspect-auto h-full w-full">
                <PieChart>
                  <ChartTooltip
                    cursor={false}
                    content={<ChartTooltipContent nameKey="key" hideLabel />}
                    isAnimationActive={isAnimationActive}
                  />
                  <Pie
                    data={[...distribution.items]}
                    isAnimationActive={isAnimationActive}
                    dataKey="count"
                    nameKey="key"
                    innerRadius="65%"
                    outerRadius="95%"
                    paddingAngle={3}
                    cornerRadius={6}
                    strokeWidth={0}
                  >
                    {distribution.items.map((item, index) => (
                      <Cell key={item.key} fill={channelColor(index)} />
                    ))}
                  </Pie>
                </PieChart>
              </ChartContainer>
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-0.5">
                <span className="text-[1.625rem] leading-none font-bold tracking-tight tabular-nums">
                  {formatCount(distribution.total)}
                </span>
                <span className="text-muted-foreground text-[0.65625rem]">
                  {m.dashboard_total_logins()}
                </span>
              </div>
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-3">
              {distribution.items.map((item, index) => (
                <div
                  key={item.key}
                  className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs"
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: channelColor(index) }}
                  />
                  <span className="text-muted-foreground min-w-14 flex-1 wrap-anywhere">
                    {channelConfig[item.key]?.label}
                  </span>
                  <span className="bg-muted hidden h-1.5 flex-1 overflow-hidden rounded-full @[17rem]/distribution:block">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${item.share}%`,
                        backgroundColor: channelColor(index),
                      }}
                    />
                  </span>
                  <span className="min-w-8 text-right font-medium tabular-nums">
                    {formatCount(item.count)}
                  </span>
                  <span className="text-muted-foreground w-10 shrink-0 text-right text-[0.6875rem] tabular-nums">
                    {item.share.toFixed(1)}%
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <ChartEmpty
            className="min-h-32 flex-1 sm:min-h-[280px]"
            title={m.dashboard_client_empty()}
            description={m.dashboard_client_empty_description()}
          />
        )}
      </div>
    </Card>
  )
}

/** 对比当前健康得分与上期得分或治理目标。 */
export function HealthRadarCard({
  dimensions,
}: {
  readonly dimensions: readonly DashboardHealthDimension[]
}) {
  const { accessibility } = useTheme()
  const isAnimationActive = accessibility['reduced-motion'] ? false : 'auto'
  const chartData = dimensions.map((dimension) => ({
    ...dimension,
    axis: RADAR_AXIS_LABELS.get(dimension.key)?.() ?? dimension.axis,
  }))

  return (
    <Card className="border-border flex h-full flex-col gap-0 py-0 shadow-none">
      <div className="px-5 pt-5">
        <p className="text-muted-foreground text-[0.6875rem] font-semibold tracking-[0.08em] uppercase">
          {m.dashboard_health_radar()}
        </p>
        <p className="text-muted-foreground mt-1.5 text-[0.71875rem]">
          {m.dashboard_health_radar_description()}
        </p>
      </div>

      <div className="flex flex-1 flex-col px-5 pt-2 pb-5">
        <ChartContainer
          config={RADAR_CONFIG}
          className="mx-auto aspect-square w-full max-w-[230px]"
        >
          <RadarChart data={chartData}>
            <PolarGrid stroke="var(--border)" />
            <PolarAngleAxis
              dataKey="axis"
              tick={{ fill: 'var(--muted-foreground)', fontSize: '0.6875rem' }}
            />
            <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
            <ChartTooltip
              cursor={false}
              content={<ChartTooltipContent />}
              isAnimationActive={isAnimationActive}
            />
            <Radar
              dataKey="baseline"
              isAnimationActive={isAnimationActive}
              stroke={SECONDARY_TONE}
              fill={SECONDARY_TONE}
              fillOpacity={0.06}
              strokeDasharray="4 4"
              strokeWidth={1.5}
            />
            <Radar
              dataKey="current"
              isAnimationActive={isAnimationActive}
              stroke={PRIMARY_TONE}
              fill={PRIMARY_TONE}
              fillOpacity={0.14}
              strokeWidth={2}
            />
          </RadarChart>
        </ChartContainer>
        <div className="text-muted-foreground mt-auto flex items-center justify-center gap-4 pt-2 text-[0.6875rem]">
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="border-chart-1 w-4 border-t-2" />
            {m.dashboard_current()}
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="border-chart-4 w-4 border-t-2 border-dashed" />
            {m.dashboard_baseline()}
          </span>
        </div>
      </div>
    </Card>
  )
}
