import { Can } from '@/components/can'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { ChartContainer, type ChartConfig } from '@/components/ui/chart'
import { DeltaBadge } from '@/features/dashboard/dashboard-charts'
import { formatCount } from '@/features/dashboard/dashboard-format'
import { formatDateTime } from '@/lib/format-date'
import { cn } from '@/lib/utils'
import { Link } from '@tanstack/react-router'
import { Megaphone, ScrollText, ShieldAlert, Inbox, type LucideIcon } from 'lucide-react'
import { useId } from 'react'
import { Area, AreaChart } from 'recharts'

import type {
  DashboardActivityItem,
  DashboardActivityKind,
  DashboardKpi,
  DashboardKpiKey,
  DashboardModuleActivity,
} from '@verluma/contract'
import type { Permission } from '@verluma/contract/permissions'

const MODULE_TONES = [1, 0.74, 0.52, 0.34, 0.2] as const

const SPARK_CONFIG = {
  value: { label: '走势', color: 'var(--chart-1)' },
} satisfies ChartConfig

/** 计数型 KPI 需要补单位，比率型指标的 `value` 已自带百分号。 */
const KPI_SUFFIX: Readonly<Record<DashboardKpiKey, string | null>> = {
  activeUsers: '人',
  operations: '次',
  loginSuccessRate: null,
  asyncHealthRate: null,
}

/** 计数指标走千分位格式化，比率指标保留契约已格式化的百分比字符串。 */
const COUNT_KPI_KEYS: ReadonlySet<DashboardKpiKey> = new Set(['activeUsers', 'operations'])

type ActivitySeverity = 'info' | 'warning' | 'danger'
type ActivityRoute =
  | '/system/audit-logs'
  | '/system/notices'
  | '/system/users'
  | '/system/roles'
  | '/system/departments'
  | '/system/dicts'
  | '/system/params'
  | '/system/exports'

const ACTIVITY_ROUTE_PERMISSIONS = {
  '/system/audit-logs': 'audit:read',
  '/system/notices': 'notice:read',
  '/system/users': 'user:read',
  '/system/roles': 'role:read',
  '/system/departments': 'department:read',
  '/system/dicts': 'dict:read',
  '/system/params': 'param:read',
  '/system/exports': 'export:read',
} satisfies Record<ActivityRoute, Permission>

const ACTIVITY_SEVERITY: Readonly<Record<DashboardActivityKind, ActivitySeverity>> = {
  audit: 'info',
  notice: 'warning',
  security_login: 'danger',
}

const ACTIVITY_ICON: Readonly<Record<DashboardActivityKind, LucideIcon>> = {
  audit: ScrollText,
  notice: Megaphone,
  security_login: ShieldAlert,
}

const SEVERITY_META: Readonly<
  Record<
    ActivitySeverity,
    {
      readonly label: string
      readonly variant: 'secondary' | 'outline' | 'destructive'
      readonly className?: string
    }
  >
> = {
  info: { label: '信息', variant: 'secondary' },
  warning: { label: '警告', variant: 'outline', className: 'border-warning/40 text-warning' },
  danger: { label: '风险', variant: 'destructive' },
}

/**
 * 把后端返回的路由白名单显式收敛为 TanStack Router 可静态校验的字面量联合，
 * 避免 `string` 直接传给 `<Link to>` 触发路由联合类型报错。
 */
function resolveActivityRoute(path: string | null): ActivityRoute | null {
  switch (path) {
    case '/system/audit-logs':
    case '/system/login-logs':
      return '/system/audit-logs'
    case '/system/notices':
      return '/system/notices'
    case '/system/users':
      return '/system/users'
    case '/system/roles':
      return '/system/roles'
    case '/system/departments':
      return '/system/departments'
    case '/system/dicts':
      return '/system/dicts'
    case '/system/params':
      return '/system/params'
    case '/system/exports':
    case '/system/imports':
      return '/system/exports'
    default:
      return null
  }
}

/** 12 点 Recharts 面积微图：无坐标轴、无交互，仅承担形状走势表达。 */
function Sparkline({ values }: { readonly values: readonly number[] }) {
  const gradientId = `spark-${useId().replace(/:/g, '')}`
  const points = values.map((value, index) => ({ index, value }))

  return (
    <ChartContainer config={SPARK_CONFIG} className="aspect-auto h-9 w-full">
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

/** 带 12 点微图的核心 KPI 卡片。 */
export function KpiCard({ kpi }: { readonly kpi: DashboardKpi }) {
  const suffix = KPI_SUFFIX[kpi.key]
  const displayValue = COUNT_KPI_KEYS.has(kpi.key) ? formatCount(kpi.numericValue) : kpi.value

  return (
    <Card className="border-border group/kpi flex flex-col gap-0 rounded-xl py-0 shadow-none">
      <div className="flex h-full flex-col px-5 py-5">
        <div className="flex items-start justify-between gap-3">
          <span className="text-muted-foreground text-[11px] font-semibold tracking-[0.13em] uppercase">
            {kpi.label}
          </span>
          <DeltaBadge delta={kpi.delta} unit={kpi.deltaUnit} />
        </div>

        <p className="mt-3.5 flex items-baseline gap-1 text-[30px] leading-none font-bold tracking-tight tabular-nums">
          {displayValue}
          {suffix && <span className="text-muted-foreground text-sm font-medium">{suffix}</span>}
        </p>
        <p className="text-muted-foreground mt-2 text-[11px]">{kpi.hint}</p>

        <div className="text-foreground mt-auto pt-3">
          <Sparkline values={kpi.spark} />
        </div>
      </div>
    </Card>
  )
}

/** 高频模块操作 Top 5 水平排行。 */
export function ModuleRankCard({ activity }: { readonly activity: DashboardModuleActivity }) {
  const hasData = activity.items.length > 0

  return (
    <Card className="border-border flex h-full flex-col gap-0 py-0 shadow-none">
      <div className="flex items-start justify-between gap-2 px-5 pt-5">
        <div>
          <p className="text-muted-foreground text-[11px] font-semibold tracking-[0.16em] uppercase">
            热门模块 Top 5
          </p>
          <p className="text-muted-foreground mt-1.5 text-[11.5px]">本期各模块管理操作次数</p>
        </div>
        <span className="bg-secondary text-secondary-foreground mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums">
          占比 {activity.topShare.toFixed(1)}%
        </span>
      </div>

      {hasData ? (
        <div className="flex flex-1 flex-col justify-center gap-4 px-5 pt-5 pb-5">
          {activity.items.map((item, index) => (
            <div key={item.resourceType} className="flex items-center gap-3">
              <span className="text-muted-foreground w-4 shrink-0 text-[11px] font-semibold tabular-nums">
                {String(index + 1).padStart(2, '0')}
              </span>
              <div className="min-w-0 flex-1">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-medium">{item.label}</span>
                  <span className="text-muted-foreground shrink-0 text-[11px] tabular-nums">
                    {formatCount(item.count)} · {item.share.toFixed(1)}%
                  </span>
                </div>
                <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                  <div
                    className="bg-primary h-full rounded-full"
                    style={{
                      width: `${item.share}%`,
                      opacity: MODULE_TONES[index] ?? 0.2,
                    }}
                  />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-5 py-8 text-center">
          <span className="bg-muted text-muted-foreground flex size-10 items-center justify-center rounded-full">
            <Inbox className="size-4" />
          </span>
          <p className="text-xs font-medium">暂无模块操作数据</p>
          <p className="text-muted-foreground text-[11px]">所选周期内还没有管理操作记录。</p>
        </div>
      )}
    </Card>
  )
}

/** 最近关键动态：审计、异常登录与公告合并时间线。 */
export function ActivityFeedCard({
  activities,
}: {
  readonly activities: readonly DashboardActivityItem[]
}) {
  return (
    <Card className="border-border flex h-full max-h-[360px] flex-col gap-0 py-0 shadow-none">
      <div className="flex items-start justify-between gap-2 px-5 pt-5">
        <div>
          <p className="text-muted-foreground text-[11px] font-semibold tracking-[0.16em] uppercase">
            最近关键动态
          </p>
          <p className="text-muted-foreground mt-1.5 text-[11.5px]">审计操作、异常登录与系统公告</p>
        </div>
        <span className="bg-secondary text-secondary-foreground mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums">
          {activities.length} 条
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-5 pb-5">
        {activities.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-8 text-center">
            <span className="bg-muted text-muted-foreground flex size-10 items-center justify-center rounded-full">
              <Inbox className="size-4" />
            </span>
            <p className="text-xs font-medium">暂无关键动态</p>
            <p className="text-muted-foreground text-[11px]">近期没有需要关注的系统事件。</p>
          </div>
        ) : (
          <ol className="before:bg-border relative space-y-4 before:absolute before:top-2 before:bottom-2 before:left-[15px] before:w-px before:content-['']">
            {activities.map((item) => {
              const Icon = ACTIVITY_ICON[item.kind]
              const severity = SEVERITY_META[ACTIVITY_SEVERITY[item.kind]]
              const route = resolveActivityRoute(item.actionPath)
              const title = <span className="truncate text-xs font-medium">{item.title}</span>

              return (
                <li key={item.id} className="relative flex gap-3">
                  <span className="bg-card ring-border text-foreground relative z-10 flex size-8 shrink-0 items-center justify-center rounded-full ring-1">
                    <Icon className="size-3.5" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-0.5 pt-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <Badge
                          variant={severity.variant}
                          className={cn('h-4 shrink-0 px-1.5 text-[10px]', severity.className)}
                        >
                          {severity.label}
                        </Badge>
                        {route ? (
                          <Can permission={ACTIVITY_ROUTE_PERMISSIONS[route]} fallback={title}>
                            <Link
                              to={route}
                              className="hover:text-foreground truncate text-xs font-medium underline-offset-2 hover:underline"
                            >
                              {item.title}
                            </Link>
                          </Can>
                        ) : (
                          title
                        )}
                      </div>
                      <time
                        className="text-muted-foreground shrink-0 text-[11px] tabular-nums"
                        dateTime={item.createdAt}
                      >
                        {formatDateTime(item.createdAt)}
                      </time>
                    </div>
                    <p className="text-muted-foreground truncate text-[11px]">{item.description}</p>
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </Card>
  )
}
