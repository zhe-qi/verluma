import { Main } from '@/components/layout/main'
import { Skeleton } from '@/components/ui/skeleton'
import { m } from '@/paraglide/messages.js'

const SKELETON_ROWS = 10

/**
 * 路由级骨架：尺寸与 ListPageShell 的工具栏、表头、行高和分页底部保持同构，
 * 在页面 chunk 加载期间占位，避免内容区空白结束后整页突然出现并引发布局跳动。
 * 非列表页（仪表盘、设置）加载时同样复用该骨架，保证内容区节奏一致。
 */
export function RouteFallbackSkeleton() {
  return (
    <Main fluid className="flex flex-1 flex-col gap-4">
      <div role="status" aria-label={m.route_loading()} className="route-skeleton-in">
        <div className="border-border bg-card overflow-hidden rounded-xl border">
          <div className="flex flex-wrap items-center gap-2 px-4 py-3">
            <Skeleton className="h-8 w-full max-w-56" />
            <Skeleton className="h-8 w-28" />
            <Skeleton className="ms-auto h-8 w-20" />
          </div>

          <div className="border-border border-t">
            <div className="bg-muted/40 flex h-10 items-center gap-6 border-b px-4">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="hidden h-3 w-32 sm:block" />
              <Skeleton className="hidden h-3 w-20 sm:block" />
              <Skeleton className="ms-auto h-3 w-16" />
            </div>

            {Array.from({ length: SKELETON_ROWS }, (_, index) => (
              <div key={index} className="flex h-12 items-center gap-6 border-b px-4 last:border-0">
                <Skeleton className="h-3.5 w-28" />
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="hidden h-3.5 w-24 sm:block" />
                <Skeleton className="hidden h-3.5 w-20 sm:block" />
                <Skeleton className="ms-auto h-3.5 w-16" />
              </div>
            ))}

            <div className="flex h-[57px] items-center justify-between gap-4 px-4">
              <Skeleton className="h-3 w-40" />
              <Skeleton className="h-7 w-56" />
            </div>
          </div>
        </div>
      </div>
    </Main>
  )
}
