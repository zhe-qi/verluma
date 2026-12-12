import { canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { ReactNode } from 'react'

/** KPI 卡片骨架：与真实卡片的分区比例保持一致，避免首次加载时布局跳动。 */
function KpiCardSkeleton() {
  return (
    <Card className="border-border @container/kpi gap-0 rounded-xl py-0 shadow-none">
      <div className="grid h-full grid-cols-[minmax(0,1fr)_auto] content-start p-3 @[15rem]/kpi:grid-rows-[auto_auto_1fr_auto] @[15rem]/kpi:gap-x-3 @[15rem]/kpi:p-5">
        <div className="col-span-2 flex items-center justify-between gap-1 @[15rem]/kpi:col-span-1">
          <Skeleton className="h-4 w-16 max-w-full" />
          <Skeleton className="size-4 shrink-0 rounded-full @[15rem]/kpi:hidden" />
        </div>
        <Skeleton className="col-span-2 row-start-2 mt-2 h-7 w-16 @[15rem]/kpi:mt-3.5 @[15rem]/kpi:h-8 @[15rem]/kpi:w-24" />
        <div className="col-span-2 row-start-3 mt-1.5 flex h-5 items-center justify-between gap-1.5 @[15rem]/kpi:contents">
          <Skeleton className="h-3 w-11 @[15rem]/kpi:col-start-2 @[15rem]/kpi:row-start-1 @[15rem]/kpi:h-4 @[15rem]/kpi:rounded-full" />
          <Skeleton className="h-4 w-11 @[15rem]/kpi:col-span-2 @[15rem]/kpi:row-start-4 @[15rem]/kpi:mt-3 @[15rem]/kpi:h-9 @[15rem]/kpi:w-full" />
        </div>
        <Skeleton className="col-span-2 row-start-4 mt-4 h-7 w-full @[15rem]/kpi:row-start-3 @[15rem]/kpi:mt-2 @[15rem]/kpi:h-3 @[15rem]/kpi:max-w-36" />
      </div>
    </Card>
  )
}

/** 图表卡片骨架：保留标题区与绘图区的等比例留白。 */
export function ChartCardSkeleton({ trend = false }: { readonly trend?: boolean }) {
  return (
    <Card className="border-border gap-0 py-0 shadow-none">
      <div className="flex flex-col gap-4 px-5 py-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-2">
            <Skeleton className="h-3 w-24 max-w-full" />
            <Skeleton className="h-3 w-40 max-w-full" />
          </div>
          {trend && (
            <Skeleton className="h-8 w-[clamp(8.75rem,44vw,12rem)] shrink-0 rounded-full md:h-9 md:w-44 md:rounded-lg" />
          )}
        </div>
        <Skeleton className={cn('h-[248px] w-full rounded-lg', trend && 'max-sm:h-44')} />
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-3 w-20" />
        </div>
      </div>
    </Card>
  )
}

/** 底部整高面板骨架：真实卡片为「标题 + 内容区」两段式且会撑满网格行高，故不画页脚。 */
export function PanelCardSkeleton() {
  return (
    <Card className="border-border gap-0 py-0 shadow-none">
      <div className="flex flex-col gap-4 px-5 py-5">
        <div className="min-w-0 space-y-2">
          <Skeleton className="h-3 w-24 max-w-full" />
          <Skeleton className="h-3 w-40 max-w-full" />
        </div>
        <Skeleton className="h-[272px] w-full rounded-lg" />
      </div>
    </Card>
  )
}

/** 路由兜底和页面共用网格，各区域数据就绪后独立替换骨架。 */
export function DashboardGrid({
  canReadAudit,
  canReadOps,
  statsFailed,
  kpis,
  healthKpi,
  trend,
  distribution,
  radar,
  modules,
  activities,
}: {
  readonly canReadAudit: boolean
  readonly canReadOps: boolean
  readonly statsFailed?: boolean
  readonly kpis?: readonly ReactNode[]
  readonly healthKpi?: ReactNode
  readonly trend?: ReactNode
  readonly distribution?: ReactNode
  readonly radar?: ReactNode
  readonly modules?: ReactNode
  readonly activities?: ReactNode
}) {
  if (statsFailed) {
    return canReadOps ? (
      <div className="grid grid-cols-1 gap-4 @[36rem]/dashboard:grid-cols-2">
        {healthKpi ?? <KpiCardSkeleton />}
        {radar ?? <PanelCardSkeleton />}
      </div>
    ) : null
  }
  const kpiCount = (kpis?.length ?? 2 + Number(canReadAudit)) + Number(canReadOps)
  return (
    <div className="flex flex-col gap-4">
      <div
        className={cn(
          'grid grid-cols-1 gap-2.5 @[17rem]/dashboard:grid-cols-2 @[38rem]/dashboard:gap-4',
          kpiCount === 3 && '@[64rem]/dashboard:grid-cols-3',
          kpiCount === 4 && '@[64rem]/dashboard:grid-cols-4',
        )}
      >
        {kpis ?? (
          <>
            {canReadAudit && <KpiCardSkeleton />}
            <KpiCardSkeleton />
            <KpiCardSkeleton />
          </>
        )}
        {canReadOps && (healthKpi ?? <KpiCardSkeleton />)}
      </div>

      <div className="grid grid-cols-1 gap-4 @[58rem]/dashboard:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {trend ?? <ChartCardSkeleton trend />}
        {distribution ?? <ChartCardSkeleton />}
      </div>

      <div
        className={cn(
          'grid grid-cols-1 gap-4 @[36rem]/dashboard:grid-cols-2',
          canReadOps && '@[64rem]/dashboard:grid-cols-3',
        )}
      >
        {canReadOps && (radar ?? <PanelCardSkeleton />)}
        {modules ?? <PanelCardSkeleton />}
        {activities ?? <PanelCardSkeleton />}
      </div>
    </div>
  )
}

/**
 * 路由级看板兜底：与 `Dashboard` 挂载后的骨架屏保持同构，
 * 并沿用同一 `max-w-[1560px]` 内容宽度，避免 chunk 加载完成后整页换宽/换高重排。
 */
export function DashboardRouteFallback() {
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadAudit = evaluateUserPermission(currentUser, 'audit:read')
  const canReadOps = canUseOptionalAction(currentUser, 'ops:read')

  return (
    <DashboardShell>
      <div className="@container/dashboard mx-auto flex w-full max-w-[1560px] min-w-0 flex-col gap-4">
        <DashboardGrid canReadAudit={canReadAudit} canReadOps={canReadOps} />
      </div>
    </DashboardShell>
  )
}
