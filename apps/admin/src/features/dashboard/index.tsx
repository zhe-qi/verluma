import { canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { useOpsStats } from '@/config/ops.gen'
import { ActivityFeedCard, KpiCard, ModuleRankCard } from '@/features/dashboard/dashboard-panels'
import { DashboardRangePicker } from '@/features/dashboard/dashboard-range-picker'
import {
  DashboardGrid,
  ChartCardSkeleton,
  PanelCardSkeleton,
} from '@/features/dashboard/dashboard-skeleton'
import { orpc } from '@/lib/orpc'
import { beginRouteProgress, endRouteProgress } from '@/lib/route-progress'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore } from '@/stores/auth-store'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { RotateCw, TriangleAlert } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'

const LazyTrendCard = lazy(async () => ({
  default: (await import('@/features/dashboard/dashboard-charts')).TrendCard,
}))
const LazyClientDistributionCard = lazy(async () => ({
  default: (await import('@/features/dashboard/dashboard-charts')).ClientDistributionCard,
}))
const LazyHealthRadarCard = lazy(async () => ({
  default: (await import('@/features/dashboard/dashboard-charts')).HealthRadarCard,
}))

import { compareIsoDateTimes, type DashboardRange } from '@verluma/contract'

function DashboardError({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <Card className="border-border rounded-xl py-0 shadow-none">
      <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <span className="bg-destructive/10 text-destructive flex size-11 items-center justify-center rounded-full">
          <TriangleAlert className="size-5" />
        </span>
        <div className="space-y-1">
          <p className="text-sm font-medium">{m.dashboard_load_failed()}</p>
          <p className="text-muted-foreground text-xs">{m.dashboard_load_failed_description()}</p>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RotateCw className="size-3.5" />
          {m.dashboard_retry()}
        </Button>
      </div>
    </Card>
  )
}

export function Dashboard() {
  const [range, setRange] = useState<DashboardRange>('30d')
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadAudit = evaluateUserPermission(currentUser, 'audit:read')
  const canReadOps = canUseOptionalAction(currentUser, 'ops:read')

  const overviewQuery = useQuery({
    ...orpc.dashboard.overview.queryOptions({ input: { range } }),
    placeholderData: keepPreviousData,
  })
  const auditQuery = useQuery({
    ...orpc.dashboard.auditStats.queryOptions({ input: { range } }),
    enabled: canReadAudit,
    placeholderData: keepPreviousData,
  })
  const opsQuery = useOpsStats(range, canReadOps)

  // 有审计权限时等待范围统计，避免先显示个人数字。切换周期时旧数据只与同一周期的面板组合。
  const scopedStats = canReadAudit && !auditQuery.isError
  const audit = scopedStats ? auditQuery.data : undefined
  const data = scopedStats ? audit : overviewQuery.data
  const visibleRange = data?.range ?? range
  const overview = overviewQuery.data?.range === visibleRange ? overviewQuery.data : undefined
  const ops =
    canReadOps && !opsQuery.isError && opsQuery.data?.range === visibleRange
      ? opsQuery.data
      : undefined
  const healthRadar = ops ? [...ops.healthRadar] : []
  if (ops && audit) {
    healthRadar.unshift({
      key: 'login_security',
      axis: m.dashboard_login_security(),
      current: audit.loginSecurity.current,
      baseline: audit.loginSecurity.previous,
    })
  }
  const activitiesById = new Map(
    [...(audit?.recentActivities ?? []), ...(overview?.recentActivities ?? [])].map((item) => [
      item.id,
      item,
    ]),
  )
  const recentActivities = [...activitiesById.values()]
    .sort(
      (left, right) =>
        compareIsoDateTimes(right.createdAt, left.createdAt) || left.id.localeCompare(right.id),
    )
    .slice(0, 10)
  const isLoading = scopedStats ? auditQuery.isLoading : overviewQuery.isLoading

  useEffect(() => {
    if (!isLoading) {
      return
    }
    beginRouteProgress()
    return () => endRouteProgress()
  }, [isLoading])
  const failedSections = [
    overviewQuery.isError ? m.dashboard_personal_stats() : null,
    canReadAudit && auditQuery.isError ? m.dashboard_audit_stats() : null,
    canReadOps && opsQuery.isError ? m.dashboard_operations_stats() : null,
  ].filter(Boolean)

  function retry() {
    if (overviewQuery.isError) {
      void overviewQuery.refetch()
    }
    if (canReadAudit && auditQuery.isError) {
      void auditQuery.refetch()
    }
    if (canReadOps && opsQuery.isError) {
      void opsQuery.refetch()
    }
  }

  return (
    <DashboardShell>
      <div className="@container/dashboard mx-auto flex w-full max-w-[1560px] min-w-0 flex-col gap-4">
        {failedSections.length > 0 && (data || isLoading) && (
          <div role="status" className="text-muted-foreground flex items-center gap-2 text-xs">
            {m.dashboard_section_load_failed({
              sections: failedSections.join(getLocale() === 'en' ? ', ' : '、'),
            })}
            <Button variant="outline" size="sm" onClick={retry}>
              {m.dashboard_retry()}
            </Button>
          </div>
        )}
        {!data && !isLoading && <DashboardError onRetry={retry} />}
        <DashboardGrid
          statsFailed={!data && !isLoading}
          canReadAudit={scopedStats}
          canReadOps={canReadOps && !opsQuery.isError}
          kpis={data?.kpis.map((kpi) => (
            <KpiCard key={kpi.key} kpi={kpi} />
          ))}
          healthKpi={ops && <KpiCard kpi={ops.asyncHealthKpi} />}
          trend={
            data && (
              <Suspense fallback={<ChartCardSkeleton trend />}>
                <LazyTrendCard
                  trend={data.trend}
                  scoped={Boolean(audit)}
                  rangePicker={<DashboardRangePicker range={range} onChange={setRange} />}
                />
              </Suspense>
            )
          }
          distribution={
            data && (
              <Suspense fallback={<ChartCardSkeleton />}>
                <LazyClientDistributionCard distribution={data.clientDistribution} />
              </Suspense>
            )
          }
          radar={
            ops && (
              <Suspense fallback={<PanelCardSkeleton />}>
                <LazyHealthRadarCard dimensions={healthRadar} />
              </Suspense>
            )
          }
          modules={data && <ModuleRankCard activity={data.moduleActivity} />}
          activities={(audit || overview) && <ActivityFeedCard activities={recentActivities} />}
        />
      </div>
    </DashboardShell>
  )
}
