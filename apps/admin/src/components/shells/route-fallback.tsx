import { ApprovalEditorRouteFallback } from '@/app/modules/approvals.gen'
import { Main } from '@/components/layout/main'
import { TableLoadingIndicator } from '@/components/shells/list-page-shell'
import { useLayout } from '@/context/layout-provider'
import { DashboardRouteFallback } from '@/features/dashboard/dashboard-skeleton'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'

/** 页面代码加载期间只保留布局与进度提示，业务控件由页面自身渲染。 */
export function RouteFallback({ routeId }: { readonly routeId: string }) {
  const { tableScrollMode } = useLayout()

  if (routeId === '/_authenticated/dashboard') {
    return <DashboardRouteFallback />
  }
  if (
    routeId === '/_authenticated/approval-flow_/$id/edit' ||
    routeId === '/_authenticated/approval-flow_/example'
  ) {
    return <ApprovalEditorRouteFallback example={routeId.endsWith('/example')} />
  }

  const isCardScroll =
    tableScrollMode === 'card' && routeId !== '/_authenticated/system/ops-monitor'

  return (
    <Main
      fluid
      fixed={isCardScroll}
      className={cn('flex flex-1 flex-col gap-4', isCardScroll && 'min-h-0')}
    >
      <div
        role="status"
        aria-label={m.route_loading()}
        className={cn(
          'border-border bg-card overflow-hidden rounded-xl border',
          isCardScroll && 'flex min-h-0 flex-1 flex-col',
        )}
      >
        <div aria-hidden="true">
          <TableLoadingIndicator />
        </div>
        {!isCardScroll ? <div aria-hidden="true" className="min-h-72" /> : null}
      </div>
    </Main>
  )
}
