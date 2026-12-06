import { evaluateUserPermission } from '@/components/can'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  ClientDistributionCard,
  HealthRadarCard,
  TrendCard,
} from '@/features/dashboard/dashboard-charts'
import { ActivityFeedCard, KpiCard, ModuleRankCard } from '@/features/dashboard/dashboard-panels'
import { DashboardRangePicker } from '@/features/dashboard/dashboard-range-picker'
import { DashboardSkeleton } from '@/features/dashboard/dashboard-skeleton'
import { orpc } from '@/lib/orpc'
import { beginRouteProgress, endRouteProgress } from '@/lib/route-progress'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore } from '@/stores/auth-store'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { RotateCw, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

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
  const canReadOps = evaluateUserPermission(currentUser, 'ops:read')

  const overviewQuery = useQuery({
    ...orpc.dashboard.overview.queryOptions({ input: { range } }),
    placeholderData: keepPreviousData,
  })
  const auditQuery = useQuery({
    ...orpc.dashboard.auditStats.queryOptions({ input: { range } }),
    enabled: canReadAudit,
    placeholderData: keepPreviousData,
  })
  const opsQuery = useQuery({
    ...orpc.dashboard.opsStats.queryOptions({ input: { range } }),
    enabled: canReadOps,
    placeholderData: keepPreviousData,
  })

  const overview = overviewQuery.data
  const audit =
    canReadAudit && !auditQuery.isError && auditQuery.data?.range === overview?.range
      ? auditQuery.data
      : undefined
  const ops =
    canReadOps && !opsQuery.isError && opsQuery.data?.range === overview?.range
      ? opsQuery.data
      : undefined
  const data = audit ?? overview
  const kpis = [...(data?.kpis ?? []), ...(ops ? [ops.asyncHealthKpi] : [])]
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
  const isLoading =
    overviewQuery.isLoading ||
    (canReadAudit && auditQuery.isLoading) ||
    (canReadOps && opsQuery.isLoading)

  useEffect(() => {
    if (!isLoading) {
      return
    }
    beginRouteProgress()
    return () => endRouteProgress()
  }, [isLoading])
  const failedSections = [
    canReadAudit && auditQuery.isError ? m.dashboard_audit_stats() : null,
    canReadOps && opsQuery.isError ? m.dashboard_operations_stats() : null,
  ].filter(Boolean)

  function retry() {
    void overviewQuery.refetch()
    if (canReadAudit) {
      void auditQuery.refetch()
    }
    if (canReadOps) {
      void opsQuery.refetch()
    }
  }

  return (
    <DashboardShell>
      <div className="@container/dashboard mx-auto flex w-full max-w-[1560px] min-w-0 flex-col gap-4">
        {isLoading ? (
          <DashboardSkeleton canReadAudit={canReadAudit} canReadOps={canReadOps} />
        ) : data ? (
          <>
            {failedSections.length > 0 && (
              <p role="status" className="text-muted-foreground text-xs">
                {m.dashboard_section_load_failed({
                  sections: failedSections.join(getLocale() === 'en' ? ', ' : '、'),
                })}
              </p>
            )}
            <div
              className={cn(
                'grid grid-cols-1 gap-2.5 @[17rem]/dashboard:grid-cols-2 @[38rem]/dashboard:gap-4',
                kpis.length === 3 && '@[64rem]/dashboard:grid-cols-3',
                kpis.length === 4 && '@[64rem]/dashboard:grid-cols-4',
              )}
            >
              {kpis.map((kpi) => (
                <KpiCard key={kpi.key} kpi={kpi} />
              ))}
            </div>

            <div className="grid grid-cols-1 gap-4 @[58rem]/dashboard:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
              <TrendCard
                trend={data.trend}
                scoped={Boolean(audit)}
                rangePicker={<DashboardRangePicker range={range} onChange={setRange} />}
              />
              <ClientDistributionCard distribution={data.clientDistribution} />
            </div>

            <div
              className={cn(
                'grid grid-cols-1 gap-4 @[36rem]/dashboard:grid-cols-2',
                ops && '@[64rem]/dashboard:grid-cols-3',
              )}
            >
              {ops && <HealthRadarCard dimensions={healthRadar} />}
              <ModuleRankCard activity={data.moduleActivity} />
              <ActivityFeedCard activities={recentActivities} />
            </div>
          </>
        ) : (
          <DashboardError onRetry={retry} />
        )}
      </div>
    </DashboardShell>
  )
}
