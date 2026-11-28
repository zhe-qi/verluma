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
import { DashboardSkeleton } from '@/features/dashboard/dashboard-skeleton'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { RotateCw, TriangleAlert } from 'lucide-react'
import { useState } from 'react'

import type { DashboardRange } from '@verluma/contract'

const RANGE_OPTIONS: ReadonlyArray<{ readonly value: DashboardRange; readonly label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 13 周' },
]

function DashboardError({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <Card className="border-border rounded-xl py-0 shadow-none">
      <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <span className="bg-destructive/10 text-destructive flex size-11 items-center justify-center rounded-full">
          <TriangleAlert className="size-5" />
        </span>
        <div className="space-y-1">
          <p className="text-sm font-medium">概览数据加载失败</p>
          <p className="text-muted-foreground text-xs">
            请检查网络连接后重试，若持续失败请联系系统管理员。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RotateCw className="size-3.5" />
          重新加载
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
      axis: '范围内登录安全度',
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
        // 时间戳均为 UTC，去掉末尾 Z 后可比较不同长度的小数秒。
        right.createdAt.slice(0, -1).localeCompare(left.createdAt.slice(0, -1)) ||
        left.id.localeCompare(right.id),
    )
    .slice(0, 10)
  const isLoading =
    overviewQuery.isLoading ||
    (canReadAudit && auditQuery.isLoading) ||
    (canReadOps && opsQuery.isLoading)
  const isFetching =
    overviewQuery.isFetching ||
    (canReadAudit && auditQuery.isFetching) ||
    (canReadOps && opsQuery.isFetching)
  const failedSections = [
    canReadAudit && auditQuery.isError ? '审计统计' : null,
    canReadOps && opsQuery.isError ? '运维统计' : null,
  ].filter(Boolean)

  function refresh() {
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
      <div className="mx-auto flex w-full max-w-[1560px] flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight">概览看板</h1>
              {isFetching && data && (
                <span className="text-muted-foreground inline-flex items-center gap-1 text-[11px]">
                  <RotateCw className="size-3 animate-spin" />
                  正在刷新
                </span>
              )}
            </div>
            <p className="text-muted-foreground mt-1 text-[11.5px] tabular-nums">
              {data
                ? `${audit ? '数据范围统计' : '个人统计'} · 更新于 ${formatDateTime(data.generatedAt)}`
                : '操作与登录统计'}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="border-border bg-muted inline-flex items-center gap-0.5 rounded-lg border p-0.5">
              {RANGE_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={option.value === range}
                  onClick={() => setRange(option.value)}
                  className={cn(
                    'focus-visible:ring-ring/50 cursor-pointer rounded-md px-2.5 py-1 text-[11.5px] transition-colors outline-none focus-visible:ring-3',
                    option.value === range
                      ? 'bg-card text-foreground font-semibold shadow-sm'
                      : 'text-muted-foreground hover:text-foreground font-medium',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <Button
              variant="outline"
              size="icon"
              aria-label="刷新概览数据"
              disabled={isFetching}
              onClick={refresh}
            >
              <RotateCw className={cn('size-4', isFetching && 'animate-spin')} />
            </Button>
          </div>
        </div>

        {isLoading ? (
          <DashboardSkeleton canReadAudit={canReadAudit} canReadOps={canReadOps} />
        ) : data ? (
          <>
            {failedSections.length > 0 && (
              <p role="status" className="text-muted-foreground text-xs">
                {failedSections.join('、')}加载失败，可刷新重试。
              </p>
            )}
            <div
              className={cn(
                'grid gap-4 sm:grid-cols-2',
                kpis.length === 3 && 'lg:grid-cols-3',
                kpis.length === 4 && 'lg:grid-cols-4',
              )}
            >
              {kpis.map((kpi) => (
                <KpiCard key={kpi.key} kpi={kpi} />
              ))}
            </div>

            <div className="grid gap-4 lg:grid-cols-12">
              <div className="lg:col-span-8">
                <TrendCard trend={data.trend} scoped={Boolean(audit)} />
              </div>
              <div className="lg:col-span-4">
                <ClientDistributionCard distribution={data.clientDistribution} />
              </div>
            </div>

            <div className={cn('grid gap-4 md:grid-cols-2', ops && 'lg:grid-cols-3')}>
              {ops && <HealthRadarCard dimensions={healthRadar} />}
              <ModuleRankCard activity={data.moduleActivity} />
              <ActivityFeedCard activities={recentActivities} />
            </div>
          </>
        ) : (
          <DashboardError onRetry={refresh} />
        )}
      </div>
    </DashboardShell>
  )
}
