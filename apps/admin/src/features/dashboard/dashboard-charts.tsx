import { Card } from '@/components/ui/card'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import {
  DELTA_TONE_CLASS,
  formatCount,
  formatDelta,
  resolveDeltaTone,
} from '@/features/dashboard/dashboard-format'
import { cn } from '@/lib/utils'
import { ArrowDownRight, ArrowUpRight, Inbox, Minus } from 'lucide-react'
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
  DashboardClientDistribution,
  DashboardHealthDimension,
  DashboardTrend,
} from '@verluma/contract'

/** 单色图表明度令牌：操作/当前值使用最深一档，登录/基线使用较浅一档。 */
const PRIMARY_TONE = 'var(--chart-1)'
const SECONDARY_TONE = 'var(--chart-4)'
const CHANNEL_TONES = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
] as const

const TREND_CONFIG = {
  operations: { label: '系统操作', color: PRIMARY_TONE },
  logins: { label: '登录次数', color: SECONDARY_TONE },
} satisfies ChartConfig

const RADAR_CONFIG = {
  current: { label: '当前值', color: PRIMARY_TONE },
  baseline: { label: '健康基线', color: SECONDARY_TONE },
} satisfies ChartConfig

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
      <p className="text-muted-foreground text-[11px]">{description}</p>
    </div>
  )
}

export function DeltaBadge({
  delta,
  unit,
}: {
  readonly delta: number
  readonly unit: 'percent' | 'points'
}) {
  const tone = resolveDeltaTone(delta)
  const Icon = tone === 'up' ? ArrowUpRight : tone === 'down' ? ArrowDownRight : Minus

  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums',
        DELTA_TONE_CLASS[tone],
      )}
    >
      <Icon className="size-3" />
      {formatDelta(delta, unit)}
    </span>
  )
}

/** 左侧主图：系统操作与登录次数双序列面积趋势。 */
export function TrendCard({
  trend,
  scoped,
}: {
  readonly trend: DashboardTrend
  readonly scoped: boolean
}) {
  const hasData = trend.points.some((point) => point.operations > 0 || point.logins > 0)

  return (
    <Card className="border-border flex h-full flex-col gap-0 overflow-hidden py-0 shadow-none">
      <div className="px-5 pt-5">
        <p className="text-muted-foreground text-[11px] font-semibold tracking-[0.16em] uppercase">
          {scoped ? '数据范围内操作趋势' : '个人操作趋势'}
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <p className="text-[34px] leading-none font-bold tracking-tight tabular-nums">
            {formatCount(trend.totalOperations)}
          </p>
          <DeltaBadge delta={trend.delta} unit="percent" />
        </div>
        <p className="text-muted-foreground mt-2 text-[11.5px]">
          本期累计管理操作量 · 同期登录 {formatCount(trend.totalLogins)} 次
        </p>
      </div>

      <div className="flex flex-1 flex-col px-2 pt-3">
        {hasData ? (
          <ChartContainer config={TREND_CONFIG} className="aspect-auto h-[248px] w-full">
            <AreaChart data={[...trend.points]} margin={{ left: 8, right: 12, top: 8, bottom: 0 }}>
              <defs>
                <linearGradient id="dashboard-operations" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={PRIMARY_TONE} stopOpacity={0.22} />
                  <stop offset="100%" stopColor={PRIMARY_TONE} stopOpacity={0} />
                </linearGradient>
                <linearGradient id="dashboard-logins" x1="0" y1="0" x2="0" y2="1">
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
              <ChartTooltip cursor={false} content={<ChartTooltipContent indicator="line" />} />
              <Area
                type="monotone"
                dataKey="logins"
                stroke={SECONDARY_TONE}
                strokeWidth={1.5}
                strokeDasharray="4 4"
                fill="url(#dashboard-logins)"
              />
              <Area
                type="monotone"
                dataKey="operations"
                stroke={PRIMARY_TONE}
                strokeWidth={2}
                fill="url(#dashboard-operations)"
              />
            </AreaChart>
          </ChartContainer>
        ) : (
          <ChartEmpty
            className="h-[248px]"
            title="暂无操作与登录数据"
            description="所选周期内还没有可展示的趋势记录。"
          />
        )}

        <div className="border-border text-muted-foreground mt-auto flex flex-wrap items-center justify-between gap-3 border-t px-3 py-3 text-[11px]">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1.5">
              <span className="bg-chart-1 size-2 rounded-full" />
              系统操作
            </span>
            <span className="flex items-center gap-1.5">
              <span className="bg-chart-4 size-2 rounded-full" />
              登录次数
            </span>
          </div>
          <span className="tabular-nums">{trend.footnote}</span>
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
  const hasData = distribution.total > 0
  const channelConfig = distribution.items.reduce<ChartConfig>((acc, item, index) => {
    acc[item.key] = { label: item.label, color: channelColor(index) }
    return acc
  }, {})

  return (
    <Card className="border-border flex h-full flex-col gap-0 overflow-hidden py-0 shadow-none">
      <div className="px-5 pt-5">
        <p className="text-muted-foreground text-[11px] font-semibold tracking-[0.16em] uppercase">
          登录终端分布
        </p>
        <p className="text-muted-foreground mt-1.5 text-[11.5px]">按客户端渠道拆分的登录占比</p>
      </div>

      <div className="flex flex-1 flex-col px-5 pt-4 pb-5">
        {hasData ? (
          <>
            <div className="relative mx-auto aspect-square w-full max-w-[196px]">
              <ChartContainer config={channelConfig} className="aspect-auto h-full w-full">
                <PieChart>
                  <ChartTooltip
                    cursor={false}
                    content={<ChartTooltipContent nameKey="key" hideLabel />}
                  />
                  <Pie
                    data={[...distribution.items]}
                    dataKey="count"
                    nameKey="key"
                    innerRadius={60}
                    outerRadius={88}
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
                <span className="text-[26px] leading-none font-bold tracking-tight tabular-nums">
                  {formatCount(distribution.total)}
                </span>
                <span className="text-muted-foreground text-[10.5px]">登录总量</span>
              </div>
            </div>

            <div className="mt-5 flex flex-col gap-3">
              {distribution.items.map((item, index) => (
                <div key={item.key} className="flex items-center gap-2.5 text-xs">
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: channelColor(index) }}
                  />
                  <span className="text-muted-foreground w-16 shrink-0">{item.label}</span>
                  <span className="bg-muted h-1.5 flex-1 overflow-hidden rounded-full">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${item.share}%`,
                        backgroundColor: channelColor(index),
                      }}
                    />
                  </span>
                  <span className="w-12 shrink-0 text-right font-medium tabular-nums">
                    {formatCount(item.count)}
                  </span>
                  <span className="text-muted-foreground w-10 shrink-0 text-right text-[11px] tabular-nums">
                    {item.share.toFixed(1)}%
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <ChartEmpty
            className="min-h-[280px] flex-1"
            title="暂无登录终端数据"
            description="所选周期内还没有终端登录记录。"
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
  return (
    <Card className="border-border flex h-full flex-col gap-0 py-0 shadow-none">
      <div className="px-5 pt-5">
        <p className="text-muted-foreground text-[11px] font-semibold tracking-[0.16em] uppercase">
          系统健康雷达
        </p>
        <p className="text-muted-foreground mt-1.5 text-[11.5px]">
          账号启用与通知触达对比治理目标，其余指标对比上期
        </p>
      </div>

      <div className="flex flex-1 flex-col px-5 pt-2 pb-5">
        <ChartContainer
          config={RADAR_CONFIG}
          className="mx-auto aspect-square w-full max-w-[230px]"
        >
          <RadarChart data={[...dimensions]}>
            <PolarGrid stroke="var(--border)" />
            <PolarAngleAxis
              dataKey="axis"
              tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
            />
            <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
            <ChartTooltip cursor={false} content={<ChartTooltipContent />} />
            <Radar
              dataKey="baseline"
              stroke={SECONDARY_TONE}
              fill={SECONDARY_TONE}
              fillOpacity={0.06}
              strokeDasharray="4 4"
              strokeWidth={1.5}
            />
            <Radar
              dataKey="current"
              stroke={PRIMARY_TONE}
              fill={PRIMARY_TONE}
              fillOpacity={0.14}
              strokeWidth={2}
            />
          </RadarChart>
        </ChartContainer>
        <div className="text-muted-foreground mt-auto flex items-center justify-center gap-4 pt-2 text-[11px]">
          <span className="flex items-center gap-1.5">
            <span className="bg-chart-1 size-2 rounded-full" />
            当前值
          </span>
          <span className="flex items-center gap-1.5">
            <span className="bg-chart-4 size-2 rounded-full" />
            健康基线
          </span>
        </div>
      </div>
    </Card>
  )
}
