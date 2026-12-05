import { Can, evaluateUserPermission } from '@/components/can'
import { Main } from '@/components/layout/main'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import {
  ListPaginationBar,
  TableLoadingIndicator,
  type ListPaginationState,
} from '@/components/shells/list-page-shell'
import {
  resolveListRouteShell,
  type ListRouteShellConfig,
} from '@/components/shells/route-shell-manifest'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useLayout } from '@/context/layout-provider'
import { DashboardRouteFallback } from '@/features/dashboard/dashboard-skeleton'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { ChevronDownIcon, DatabaseZap, ListFilter, RefreshCw, Trash2 } from 'lucide-react'

const NOOP = () => {}

const PENDING_PAGINATION: ListPaginationState = {
  page: 1,
  pageSize: 20,
  total: undefined,
  onPageChange: NOOP,
  onPageSizeChange: NOOP,
}

/**
 * 列表页路由级同构表壳：
 * - 在页面 JS chunk 加载期间直接呈现真实工具栏、筛选、权限按钮、真实表头与底部分页栏；
 * - 读取 `useLayout().tableScrollMode` 与已加载的 `auth.user.permissions`，
 *   卡片铺满模式下第 0ms 即撑满视口且提前隐藏无权按钮与列，彻底消除骨架违和感与高度跳变。
 */
function ListRouteFallback({ config }: { readonly config: ListRouteShellConfig }) {
  const { tableScrollMode } = useLayout()
  const isCardScroll = tableScrollMode === 'card'
  const currentUser = useAuthStore((state) => state.auth.user)

  const visibleActions = (config.actions ?? []).filter((action) =>
    evaluateUserPermission(currentUser, action.permission),
  )
  const visibleColumns = config.columns.filter((col) =>
    evaluateUserPermission(currentUser, col.permission),
  )
  const visibleTabs = config.segmented
    ? config.segmented.tabs.filter((tab) => evaluateUserPermission(currentUser, tab.permission))
    : []

  const hasFilters = Boolean(
    visibleTabs.length > 0 ||
    config.search ||
    (config.selects && config.selects.length > 0) ||
    config.hasFilterPanel,
  )
  const hasToolbar = hasFilters || visibleActions.length > 0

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
        {hasToolbar ? (
          <div
            inert
            className={cn(
              'pointer-events-none flex flex-col gap-3 px-4 py-3 select-none',
              isCardScroll && 'shrink-0',
            )}
          >
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                {config.segmented && visibleTabs.length > 0 ? (
                  <div
                    role="tablist"
                    aria-label={config.segmented.ariaLabel()}
                    className={cn(
                      'border-border bg-muted/40 inline-flex items-center rounded-lg border p-0.5',
                      config.segmented.style === 'compact' ? 'gap-0.5' : 'gap-1',
                    )}
                  >
                    {visibleTabs.map((tab) => {
                      const active = tab.value === config.segmented?.activeValue
                      return (
                        <button
                          key={tab.value}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className={cn(
                            'rounded-md px-3 font-medium whitespace-nowrap transition-colors',
                            config.segmented?.style === 'compact'
                              ? 'py-1 text-xs'
                              : 'inline-flex h-7 items-center text-sm',
                            active
                              ? 'bg-background text-foreground shadow-sm'
                              : 'text-muted-foreground',
                          )}
                        >
                          {tab.label()}
                        </button>
                      )
                    })}
                  </div>
                ) : null}

                {config.search ? (
                  <TableSearchInput
                    value=""
                    onChange={NOOP}
                    placeholder={config.search.placeholder()}
                    className={config.search.className}
                  />
                ) : null}

                {config.selects?.map((select) => (
                  <button
                    key={select.key}
                    type="button"
                    aria-label={select.allLabel()}
                    className={cn(
                      'border-input dark:bg-input/30 flex h-8 w-fit min-w-32 items-center justify-between gap-1.5 rounded-lg border bg-transparent py-2 ps-2.5 pe-2 text-sm whitespace-nowrap select-none',
                      select.className,
                    )}
                  >
                    <span className="line-clamp-1 flex-1 text-start">{select.allLabel()}</span>
                    <ChevronDownIcon className="text-muted-foreground size-4 shrink-0" />
                  </button>
                ))}

                {config.hasFilterPanel ? (
                  <Button type="button" variant="outline" title={m.filter_open_advanced()}>
                    <ListFilter className="size-4" />
                    {m.filter_label()}
                  </Button>
                ) : null}
              </div>

              {visibleActions.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  {visibleActions.map((action) => {
                    const Icon = action.icon
                    return (
                      <Button
                        key={action.key}
                        type="button"
                        variant={action.variant}
                        size={action.size}
                        aria-label={action.ariaLabel?.()}
                      >
                        <Icon className={action.iconClassName} />
                        {action.label ? action.label() : null}
                      </Button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <div
          className={cn(
            hasToolbar && 'border-border border-t',
            isCardScroll && 'min-h-0 flex-1 overflow-auto',
          )}
        >
          <Table>
            <TableHeader>
              <TableRow>
                {visibleColumns.map((col) => (
                  <TableHead key={col.id} className={col.className}>
                    {col.kind === 'checkbox' ? (
                      <Checkbox disabled aria-label={col.label?.()} />
                    ) : (
                      col.label?.()
                    )}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow className="border-0 hover:bg-transparent">
                <TableCell colSpan={Math.max(1, visibleColumns.length)} className="p-0 align-top">
                  <TableLoadingIndicator />
                  {!isCardScroll ? <div aria-hidden="true" className="min-h-72" /> : null}
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>

        {isCardScroll && config.hasPagination ? (
          <ListPaginationBar isCardScroll pagination={PENDING_PAGINATION} pending />
        ) : null}
      </div>
    </Main>
  )
}

/**
 * 运行监控页路由级同构外壳：直接呈现运行态与缓存治理分区标题、权限操作按钮与表壳。
 */
function OpsMonitorRouteFallback() {
  return (
    <DashboardShell>
      <div
        role="status"
        aria-label={m.route_loading()}
        inert
        className="pointer-events-none flex flex-col gap-4 select-none"
      >
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-medium">{m.ops_runtime_title()}</h2>
            <div className="flex items-center gap-3">
              <span className="text-muted-foreground flex items-center gap-2 text-xs">
                <Checkbox disabled />
                {m.ops_runtime_auto_refresh()}
              </span>
              <Button type="button" variant="outline" size="sm">
                <RefreshCw />
                {m.ops_runtime_refresh()}
              </Button>
            </div>
          </div>

          <Card className="overflow-hidden py-0">
            <TableLoadingIndicator />
            <div aria-hidden="true" className="min-h-32" />
          </Card>
        </section>

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-medium">{m.ops_cache_title()}</h2>
            <span className="text-muted-foreground text-xs">{m.ops_cache_subtitle()}</span>
          </div>

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <DatabaseZap className="text-muted-foreground size-4" />
                    {m.ops_cache_overview_title()}
                  </CardTitle>
                  <CardDescription>{m.ops_cache_overview_desc()}</CardDescription>
                </div>
                <Can permission="ops:write">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" variant="outline" size="sm">
                      <RefreshCw />
                      {m.ops_cache_refresh_authz()}
                    </Button>
                    <Button type="button" variant="destructive" size="sm">
                      <Trash2 />
                      {m.ops_cache_purge()}
                    </Button>
                  </div>
                </Can>
              </div>
            </CardHeader>
            <CardContent className="px-0 pb-0">
              <TableLoadingIndicator />
              <div aria-hidden="true" className="min-h-40" />
            </CardContent>
          </Card>
        </section>
      </div>
    </DashboardShell>
  )
}

/** 兜底通用壳（仅用于尚未声明专属外壳的新增路由，保持布局铺满模式一致）。 */
function GenericRouteFallback() {
  const { tableScrollMode } = useLayout()
  const isCardScroll = tableScrollMode === 'card'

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
        <TableLoadingIndicator />
        {!isCardScroll ? <div aria-hidden="true" className="min-h-72" /> : null}
      </div>
    </Main>
  )
}

/**
 * 路由级 Suspense 兜底分发器：按路由 ID 选择对应页面的同构真实壳子。
 */
export function RouteFallback({
  routeId,
  href,
}: {
  readonly routeId: string
  readonly href: string
}) {
  const currentUser = useAuthStore((state) => state.auth.user)

  if (routeId === '/_authenticated/') {
    return <DashboardRouteFallback />
  }
  if (routeId === '/_authenticated/system/ops-monitor') {
    return <OpsMonitorRouteFallback />
  }

  const canReadImports = evaluateUserPermission(currentUser, 'import:read')
  const listConfig = resolveListRouteShell(routeId, href, canReadImports)
  if (listConfig) {
    return <ListRouteFallback config={listConfig} />
  }

  return <GenericRouteFallback />
}
