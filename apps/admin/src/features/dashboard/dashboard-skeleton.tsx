import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import {
  createWorkbenchPreset,
  workbenchEntries,
  type WorkbenchCard,
  type WorkbenchCapabilities,
} from '@verluma/contract'

import { dashboardCapabilities } from './workbench-data'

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
function ChartCardSkeleton({ trend = false }: { readonly trend?: boolean }) {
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
function PanelCardSkeleton() {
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

const widths = {
  quarter: '@[64rem]/dashboard:col-span-3',
  third: '@[64rem]/dashboard:col-span-4',
  half: '@[64rem]/dashboard:col-span-6',
  wide: '@[64rem]/dashboard:col-span-8',
  full: '@[64rem]/dashboard:col-span-12',
}
export const gridClass = 'grid grid-cols-12 gap-x-2.5 gap-y-4 @[38rem]/dashboard:gap-x-4'

export function cardClass(card: WorkbenchCard | { type: 'Hidden' }) {
  return cn(
    'col-span-full min-w-0',
    card.type === 'Metric' && card.props.width !== 'full' && '@[17rem]/dashboard:col-span-6',
    card.type !== 'Hidden' &&
      (card.props.width === 'quarter' ||
        card.props.width === 'third' ||
        card.props.width === 'half') &&
      '@[36rem]/dashboard:col-span-6',
    card.type !== 'Hidden' && widths[card.props.width],
  )
}

export function CardSkeleton({ type }: { type: WorkbenchCard['type'] }) {
  if (type === 'Metric') {
    return <KpiCardSkeleton />
  }
  if (type === 'Trend' || type === 'Distribution') {
    return <ChartCardSkeleton trend={type === 'Trend'} />
  }
  return <PanelCardSkeleton />
}

/** 初次读取版本前按当前授权的预设占位，真实定义返回后按每张卡片的宽度独立加载。 */
export function DashboardSkeleton({ caps }: { caps: WorkbenchCapabilities }) {
  return (
    <>
      <Skeleton className="h-9 w-full" />
      <div className={gridClass}>
        {workbenchEntries(createWorkbenchPreset(caps)).map(
          ({ id, card }) =>
            card.type !== 'Hidden' && (
              <div key={id} className={cardClass(card)}>
                <Skeleton className="mb-1 h-4 w-16" />
                <CardSkeleton type={card.type} />
              </div>
            ),
        )}
      </div>
    </>
  )
}

export function DashboardRouteFallback() {
  const currentUser = useAuthStore((state) => state.auth.user)
  return (
    <DashboardShell>
      <div className="@container/dashboard mx-auto flex w-full max-w-[1560px] min-w-0 flex-col gap-4">
        <DashboardSkeleton caps={dashboardCapabilities(currentUser)} />
      </div>
    </DashboardShell>
  )
}
