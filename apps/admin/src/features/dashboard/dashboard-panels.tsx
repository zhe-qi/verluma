import { Can } from '@/components/can'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { ChartContainer, type ChartConfig } from '@/components/ui/chart'
import { DeltaBadge } from '@/features/dashboard/dashboard-charts'
import { formatCount } from '@/features/dashboard/dashboard-format'
import { formatDateTime } from '@/lib/format-date'
import { isInstalledPage } from '@/lib/route-chunks'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Link } from '@tanstack/react-router'
import {
  Activity,
  MousePointerClick,
  UsersRound,
  ShieldCheck,
  Megaphone,
  ScrollText,
  ShieldAlert,
  Inbox,
  type LucideIcon,
} from 'lucide-react'
import { useId } from 'react'
import { Area, AreaChart } from 'recharts'

import type {
  DashboardActivityItem,
  DashboardActivityKind,
  DashboardKpi,
  DashboardKpiKey,
  DashboardModuleActivity,
} from '@verluma/contract'
import { isPermission } from '@verluma/contract/permissions'

const MODULE_TONES = [1, 0.74, 0.52, 0.34, 0.2] as const

const KPI_COPY = {
  activeUsers: {
    icon: UsersRound,
    label: m.dashboard_kpi_active_users,
    hint: m.dashboard_kpi_active_users_hint,
  },
  operations: {
    icon: MousePointerClick,
    label: m.dashboard_kpi_operations,
    hint: m.dashboard_kpi_operations_hint,
  },
  loginSuccessRate: {
    icon: ShieldCheck,
    label: m.dashboard_kpi_sign_in_rate,
    hint: m.dashboard_kpi_sign_in_rate_hint,
  },
  asyncHealthRate: {
    icon: Activity,
    label: m.dashboard_kpi_async_health,
    hint: m.dashboard_kpi_async_health_hint,
  },
} satisfies Record<DashboardKpiKey, { icon: LucideIcon; label: () => string; hint: () => string }>

const MODULE_LABELS = new Map<string, () => string>([
  ['user', m.nav_users],
  ['role', m.nav_roles],
  ['department', m.permission_group_department],
  ['dict', m.exports_job_type_dicts],
  ['dict_type', m.exports_job_type_dicts],
  ['dict_item', m.exports_job_type_dicts],
  ['param', m.nav_params],
  ['notice', m.inbox_tab_notices],
  ['notification', m.dashboard_module_notifications],
  ['resource', m.nav_resources],
  ['export', m.permission_group_export],
  ['export_job', m.permission_group_export],
  ['import', m.permission_group_import],
  ['import_job', m.permission_group_import],
  ['session', m.dashboard_module_sessions],
  ['passkey', m.settings_passkey],
  ['webhook_event', m.dashboard_module_webhook_events],
  ['ops_cache', m.dashboard_module_cache],
  ['audit_log', m.nav_audit_logs],
  ['auth', m.dashboard_module_authentication],
  ['permission', m.dashboard_module_policies],
  ['menu', m.dashboard_module_menus],
])

const SPARK_CONFIG = {
  value: { label: m.dashboard_sparkline(), color: 'var(--chart-1)' },
} satisfies ChartConfig

/** 计数型 KPI 需要补单位，比率型指标的 `value` 已自带百分号。 */
const KPI_SUFFIX: Readonly<Record<DashboardKpiKey, string | null>> = {
  activeUsers: m.dashboard_people_unit(),
  operations: m.dashboard_operations_unit(),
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
} as const satisfies Record<ActivityRoute, string>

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
      readonly variant: 'secondary' | 'destructive'
      readonly className?: string
    }
  >
> = {
  info: { label: m.dashboard_severity_info(), variant: 'secondary' },
  warning: {
    label: m.dashboard_severity_warning(),
    variant: 'secondary',
    className:
      'bg-warning/15 text-[color:color-mix(in_oklch,var(--warning)_62%,var(--foreground))]',
  },
  danger: { label: m.dashboard_severity_danger(), variant: 'destructive' },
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

/** 带 12 点微图的核心 KPI 卡片。 */
export function KpiCard({ kpi }: { readonly kpi: DashboardKpi }) {
  const { icon: Icon, label, hint } = KPI_COPY[kpi.key]
  const suffix = KPI_SUFFIX[kpi.key]
  const displayValue = COUNT_KPI_KEYS.has(kpi.key) ? formatCount(kpi.numericValue) : kpi.value

  return (
    <Card className="border-border group/kpi @container/kpi flex flex-col gap-0 rounded-xl py-0 shadow-none">
      <div className="grid h-full grid-cols-[minmax(0,1fr)_auto] content-start p-3 @[15rem]/kpi:grid-rows-[auto_auto_1fr_auto] @[15rem]/kpi:gap-x-3 @[15rem]/kpi:p-5">
        <div className="col-span-2 flex items-center justify-between gap-1 @[15rem]/kpi:col-span-1">
          <span className="text-muted-foreground text-xs font-medium @[15rem]/kpi:text-[0.6875rem] @[15rem]/kpi:font-semibold @[15rem]/kpi:tracking-[0.13em] @[15rem]/kpi:uppercase">
            {label()}
          </span>
          <Icon
            aria-hidden="true"
            className="text-muted-foreground/75 size-4 shrink-0 stroke-[1.6] @[15rem]/kpi:hidden"
          />
        </div>
        <p className="col-span-2 row-start-2 mt-2 text-[1.75rem] leading-none font-semibold tracking-tight wrap-anywhere tabular-nums @[15rem]/kpi:mt-3.5 @[15rem]/kpi:text-[1.875rem] @[15rem]/kpi:font-bold">
          {displayValue}
          {suffix && (
            <span className="text-muted-foreground text-xs font-medium tracking-normal @[15rem]/kpi:text-sm">
              {'\u00a0'}
              {suffix}
            </span>
          )}
        </p>
        <div className="col-span-2 row-start-3 mt-1.5 flex min-h-5 flex-wrap items-center justify-between gap-1.5 @[15rem]/kpi:contents">
          <DeltaBadge
            delta={kpi.delta}
            unit={kpi.deltaUnit}
            className="@max-[15rem]/kpi:shrink-0 @max-[15rem]/kpi:rounded-none @max-[15rem]/kpi:border-0 @max-[15rem]/kpi:p-0 @max-[15rem]/kpi:font-medium @[15rem]/kpi:col-start-2 @[15rem]/kpi:row-start-1 @[15rem]/kpi:self-start"
          />
          <div className="w-11 min-w-0 opacity-55 @[15rem]/kpi:col-span-2 @[15rem]/kpi:row-start-4 @[15rem]/kpi:w-full @[15rem]/kpi:pt-3 @[15rem]/kpi:opacity-100">
            <Sparkline values={kpi.spark} />
          </div>
        </div>
        <p className="text-muted-foreground border-border/60 col-span-2 row-start-4 mt-2 border-t pt-2 text-[0.6875rem] leading-snug @[15rem]/kpi:row-start-3 @[15rem]/kpi:border-0 @[15rem]/kpi:pt-0">
          {hint()}
        </p>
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
          <p className="text-muted-foreground text-[0.6875rem] font-semibold tracking-[0.16em] uppercase">
            {m.dashboard_top_modules()}
          </p>
          <p className="text-muted-foreground mt-1.5 text-[0.71875rem]">
            {m.dashboard_top_modules_description()}
          </p>
        </div>
        <span className="bg-secondary text-secondary-foreground mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold tabular-nums">
          {m.dashboard_top_share({ share: activity.topShare.toFixed(1) })}
        </span>
      </div>

      {hasData ? (
        <div className="flex flex-1 flex-col justify-center gap-4 px-5 pt-5 pb-5">
          {activity.items.map((item, index) => (
            <div key={item.resourceType} className="flex items-center gap-3">
              <span className="text-muted-foreground w-4 shrink-0 text-[0.6875rem] font-semibold tabular-nums">
                {String(index + 1).padStart(2, '0')}
              </span>
              <div className="min-w-0 flex-1">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-medium">
                    {MODULE_LABELS.get(item.resourceType)?.() ?? item.label}
                  </span>
                  <span className="text-muted-foreground shrink-0 text-[0.6875rem] tabular-nums">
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
          <p className="text-xs font-medium">{m.dashboard_modules_empty()}</p>
          <p className="text-muted-foreground text-[0.6875rem]">
            {m.dashboard_modules_empty_description()}
          </p>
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
    <Card className="border-border flex h-full flex-col gap-0 py-0 shadow-none sm:max-h-[360px]">
      <div className="flex shrink-0 items-start justify-between gap-2 px-5 pt-5 pb-3">
        <div>
          <p className="text-muted-foreground text-[0.6875rem] font-semibold tracking-[0.16em] uppercase">
            {m.dashboard_recent_activity()}
          </p>
          <p className="text-muted-foreground mt-1.5 text-[0.71875rem]">
            {m.dashboard_recent_activity_description()}
          </p>
        </div>
        <span className="bg-secondary text-secondary-foreground mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold tabular-nums">
          {m.dashboard_activity_count({ count: activities.length })}
        </span>
      </div>

      <div className="min-h-0 flex-1 px-5 pt-2 pb-5 sm:overflow-y-auto sm:overscroll-contain">
        {activities.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-8 text-center">
            <span className="bg-muted text-muted-foreground flex size-10 items-center justify-center rounded-full">
              <Inbox className="size-4" />
            </span>
            <p className="text-xs font-medium">{m.dashboard_recent_activity_empty()}</p>
            <p className="text-muted-foreground text-[0.6875rem]">
              {m.dashboard_recent_activity_empty_description()}
            </p>
          </div>
        ) : (
          <ol className="before:bg-border relative space-y-4 before:absolute before:top-2 before:bottom-2 before:left-[15px] before:w-px before:content-['']">
            {activities.map((item) => {
              const Icon = ACTIVITY_ICON[item.kind]
              const severity = SEVERITY_META[ACTIVITY_SEVERITY[item.kind]]
              const route = resolveActivityRoute(item.actionPath)
              const permission = route && ACTIVITY_ROUTE_PERMISSIONS[route]
              const title = (
                <span className="block text-sm font-medium wrap-anywhere sm:truncate sm:text-xs">
                  {item.title}
                </span>
              )

              return (
                <li key={item.id} className="relative flex gap-3">
                  <span
                    className={cn(
                      'bg-card ring-border text-foreground relative z-10 flex size-8 shrink-0 items-center justify-center rounded-full ring-1',
                      item.kind === 'notice' &&
                        'text-warning ring-warning/25 bg-[color:color-mix(in_oklch,var(--warning)_12%,var(--card))]',
                    )}
                  >
                    <Icon className="size-3.5" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1 pt-0.5">
                    {route && isInstalledPage(route) && permission && isPermission(permission) ? (
                      <Can permission={permission} fallback={title}>
                        <Link
                          to={route}
                          className="hover:text-foreground block text-sm font-medium wrap-anywhere underline-offset-2 hover:underline sm:truncate sm:text-xs"
                        >
                          {item.title}
                        </Link>
                      </Can>
                    ) : (
                      title
                    )}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <Badge
                        variant={severity.variant}
                        className={cn('h-4 px-1.5 text-[0.625rem]', severity.className)}
                      >
                        {severity.label}
                      </Badge>
                      <time
                        className="text-muted-foreground text-[0.6875rem] tabular-nums"
                        dateTime={item.createdAt}
                      >
                        {formatDateTime(item.createdAt)}
                      </time>
                    </div>
                    <p className="text-muted-foreground text-xs wrap-anywhere sm:truncate sm:text-[0.6875rem]">
                      {item.description}
                    </p>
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
