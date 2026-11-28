import { evaluateUserPermission } from '@/components/can'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

/** KPI 卡片骨架：与真实卡片的分区比例保持一致，避免首次加载时布局跳动。 */
function KpiCardSkeleton() {
  return (
    <Card className="border-border gap-0 rounded-xl py-0 shadow-none">
      <div className="flex h-full flex-col px-5 py-5">
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-4 w-11 rounded-full" />
        </div>
        <Skeleton className="mt-4 h-8 w-24" />
        <Skeleton className="mt-3 h-3 w-36" />
        <Skeleton className="mt-auto h-9 w-full" />
      </div>
    </Card>
  )
}

/** 图表卡片骨架：保留标题区与绘图区的等比例留白。 */
function ChartCardSkeleton({ className }: { readonly className?: string }) {
  return (
    <Card className="border-border gap-0 py-0 shadow-none">
      <div className={className ?? 'flex flex-col gap-4 px-5 py-5'}>
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-2">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-40" />
          </div>
          <Skeleton className="h-4 w-14 rounded-full" />
        </div>
        <Skeleton className="h-[248px] w-full rounded-lg" />
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-3 w-20" />
        </div>
      </div>
    </Card>
  )
}

/** 底部整高面板骨架：真实卡片为「标题 + 内容区」两段式且会撑满网格行高，故不画页脚。 */
function PanelCardSkeleton() {
  return (
    <Card className="border-border gap-0 py-0 shadow-none">
      <div className="flex flex-col gap-4 px-5 py-5">
        <div className="space-y-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-3 w-40" />
        </div>
        <Skeleton className="h-[272px] w-full rounded-lg" />
      </div>
    </Card>
  )
}

/** 概览看板首屏骨架屏：完整还原真实页面的网格与卡片排版。 */
export function DashboardSkeleton({
  canReadAudit,
  canReadOps,
}: {
  readonly canReadAudit: boolean
  readonly canReadOps: boolean
}) {
  const kpiCount = 2 + Number(canReadAudit) + Number(canReadOps)
  return (
    <div className="flex flex-col gap-4">
      <div
        className={cn(
          'grid gap-4 sm:grid-cols-2',
          kpiCount === 3 && 'lg:grid-cols-3',
          kpiCount === 4 && 'lg:grid-cols-4',
        )}
      >
        {canReadAudit && <KpiCardSkeleton />}
        <KpiCardSkeleton />
        <KpiCardSkeleton />
        {canReadOps && <KpiCardSkeleton />}
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <ChartCardSkeleton />
        </div>
        <div className="lg:col-span-4">
          <ChartCardSkeleton />
        </div>
      </div>

      <div className={cn('grid gap-4 md:grid-cols-2', canReadOps && 'lg:grid-cols-3')}>
        {canReadOps && <PanelCardSkeleton />}
        <PanelCardSkeleton />
        <PanelCardSkeleton />
      </div>
    </div>
  )
}

/**
 * 路由级看板兜底：与 `Dashboard` 挂载后的「页头 + 骨架屏」保持同构，
 * 并沿用同一 `max-w-[1560px]` 内容宽度，避免 chunk 加载完成后整页换宽/换高重排。
 */
export function DashboardRouteFallback() {
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadAudit = evaluateUserPermission(currentUser, 'audit:read')
  const canReadOps = evaluateUserPermission(currentUser, 'ops:read')

  return (
    <DashboardShell>
      <div className="mx-auto flex w-full max-w-[1560px] flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2.5">
            <Skeleton className="h-5 w-28" />
            <Skeleton className="h-3.5 w-44" />
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-8 w-44 rounded-lg" />
            <Skeleton className="size-9 rounded-md" />
          </div>
        </div>
        <DashboardSkeleton canReadAudit={canReadAudit} canReadOps={canReadOps} />
      </div>
    </DashboardShell>
  )
}
