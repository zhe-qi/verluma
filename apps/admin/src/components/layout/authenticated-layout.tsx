import { AdminHeader } from '@/components/layout/admin-header'
import { AppSidebar } from '@/components/layout/app-sidebar'
import { RouteProgressSignal } from '@/components/navigation-progress'
import { RouteFallbackSkeleton } from '@/components/shells/route-fallback'
import { SkipToMain } from '@/components/skip-to-main'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { LayoutProvider } from '@/context/layout-provider'
import { SearchProvider } from '@/context/search-provider'
import { DashboardRouteFallback } from '@/features/dashboard/dashboard-skeleton'
import { normalizeTabKey, resolveTabMeta } from '@/lib/route-tabs'
import { useAdminSseStream } from '@/lib/sse'
import { getStoredValue } from '@/lib/storage'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { Outlet, useLocation, useMatches } from '@tanstack/react-router'
import { Activity, type ComponentType, lazy, Suspense, useEffect } from 'react'

interface AuthenticatedLayoutProps {
  readonly children?: React.ReactNode
}

// 使用标准 React.lazy 映射已认证子路由组件，配合 React 19 <Activity> 实现稳定缓存与代码分割，
// 避免直接调用 TanStack autoCodeSplitting 的 lazyRouteComponent 在隐藏/显示切换时触发子树重挂载
const ROUTE_COMPONENTS: Partial<Record<string, ComponentType>> = {
  '/_authenticated/': lazy(() =>
    import('@/features/dashboard').then((m) => ({ default: m.Dashboard })),
  ),
  '/_authenticated/example': lazy(() =>
    import('@/features/_example').then((m) => ({ default: m.ExampleCrudPage })),
  ),
  '/_authenticated/settings/': lazy(() =>
    import('@/features/settings').then((m) => ({ default: m.Settings })),
  ),
  '/_authenticated/system/audit-logs': lazy(() =>
    import('@/features/system/audit-logs').then((m) => ({ default: m.AuditLogsPage })),
  ),
  '/_authenticated/system/departments': lazy(() =>
    import('@/features/system/departments').then((m) => ({ default: m.DepartmentsPage })),
  ),
  '/_authenticated/system/dicts': lazy(() =>
    import('@/features/system/dicts').then((m) => ({ default: m.DictsPage })),
  ),
  '/_authenticated/system/exports': lazy(() =>
    import('@/features/system/exports').then((m) => ({ default: m.ExportsPage })),
  ),
  '/_authenticated/system/params': lazy(() =>
    import('@/features/system/params').then((m) => ({ default: m.ParamsPage })),
  ),
  '/_authenticated/system/resources': lazy(() =>
    import('@/features/system/resources').then((m) => ({ default: m.ResourcesPage })),
  ),
  '/_authenticated/system/roles': lazy(() =>
    import('@/features/system/roles').then((m) => ({ default: m.RolesPage })),
  ),
  '/_authenticated/system/sessions': lazy(() =>
    import('@/features/system/sessions').then((m) => ({ default: m.SessionsPage })),
  ),
  '/_authenticated/system/users': lazy(() =>
    import('@/features/system/users').then((m) => ({ default: m.UsersPage })),
  ),
}

function CachedRouteOutlet() {
  const matches = useMatches()
  const location = useLocation()
  const tabs = useTabsStore((state) => state.tabs)
  const openTab = useTabsStore((state) => state.openTab)
  // 退出登录 / 会话失效会先清空 auth，再跳转；此时标签已被重置，
  // 若继续把旧路由写回 store，会导致重新登录后旧标签「复活」。
  const isAuthenticated = useAuthStore((state) => state.auth.user !== null)

  const activeChildMatch = [...matches]
    .reverse()
    .find((match) => match.routeId.startsWith('/_authenticated/'))

  // 以命中路由自身的 pathname 作为标签键：401 重定向到 /sign-in 时 location 可能先行更新，
  // 而 matches 仍停留在上一个已认证路由，直接用 location.pathname 会写入 "/sign-in" 脏标签。
  const matchedPathname = activeChildMatch?.pathname
  const currentKey = matchedPathname ? normalizeTabKey(matchedPathname) : ''
  const currentTitle = currentKey ? resolveTabMeta(currentKey).title : ''
  const currentRouteId = activeChildMatch?.routeId ?? ''
  const locationKey = normalizeTabKey(location.pathname)
  const currentHref = locationKey === currentKey ? location.href : (matchedPathname ?? '')

  useEffect(() => {
    if (!isAuthenticated || !currentRouteId || !currentKey) {
      return
    }
    // 导航提交前 location 可能已先行切换，而 matches 仍停留在旧路由；
    // 此时若继续把旧路由写回 store，会把用户刚关闭的标签重新加回来。
    if (locationKey !== currentKey) {
      return
    }
    openTab({
      key: currentKey,
      href: currentHref,
      title: currentTitle,
      routeId: currentRouteId,
      pinned: currentKey === '/',
    })
  }, [isAuthenticated, currentKey, currentRouteId, currentTitle, currentHref, locationKey, openTab])

  // 首帧导航尚未写入 Zustand 时同步补入渲染列表，避免切换路由出现一帧闪烁；
  // 即使过渡期 currentRouteId 暂为空，也保持已缓存的 <Activity> 树不卸载
  const hasCurrent = !currentRouteId || tabs.some((item) => item.key === currentKey)
  const effectiveTabs = hasCurrent
    ? tabs
    : [
        ...tabs,
        {
          key: currentKey,
          href: currentHref,
          title: currentTitle,
          routeId: currentRouteId,
          pinned: currentKey === '/',
          refreshVersion: 0,
        },
      ]
  return (
    <>
      {effectiveTabs.map((tab) => {
        const RouteComponent = ROUTE_COMPONENTS[tab.routeId]
        // 路由提交时直接显示目标页，标签信息由 effect 同步到 store。
        const isActive = tab.key === currentKey
        // 仅给当前激活路由打标记：隐藏标签页仍留在 DOM 中，若不做区分，
        // 卡片滚动模式的 `:has([data-layout=fixed])` 会误命中隐藏表格并锁死其他页面高度。
        const activeAttr = isActive ? '' : undefined
        if (!RouteComponent) {
          return isActive ? (
            <div
              key={tab.key}
              data-active-route={activeAttr}
              className="flex min-h-0 flex-1 flex-col"
            >
              <Outlet />
            </div>
          ) : null
        }
        // 看板与列表页的骨架同构对象不同：看板兜底复用「页头 + 网格骨架」，
        // 避免先闪一次全宽表格骨架再切成窄栏卡片造成明显重排。
        const fallback =
          tab.routeId === '/_authenticated/' ? (
            <DashboardRouteFallback />
          ) : (
            <RouteFallbackSkeleton />
          )
        return (
          <Activity
            key={`${tab.key}-${tab.refreshVersion}`}
            name={tab.key}
            mode={isActive ? 'visible' : 'hidden'}
          >
            <Suspense
              fallback={
                <>
                  <RouteProgressSignal />
                  {fallback}
                </>
              }
            >
              <div data-active-route={activeAttr} className="flex min-h-0 flex-1 flex-col">
                <RouteComponent />
              </div>
            </Suspense>
          </Activity>
        )
      })}
      {!currentRouteId && (
        <div data-active-route="" className="flex min-h-0 flex-1 flex-col">
          <Outlet />
        </div>
      )}
    </>
  )
}

export function AuthenticatedLayout({ children }: AuthenticatedLayoutProps) {
  const defaultOpen = getStoredValue('sidebar_state') !== 'false'
  useAdminSseStream()

  return (
    <SearchProvider>
      <LayoutProvider>
        <SidebarProvider defaultOpen={defaultOpen}>
          <SkipToMain />
          <AppSidebar />
          <SidebarInset
            className={cn(
              '@container/content',
              'has-[[data-active-route]_[data-layout=fixed]]:h-svh',
              'peer-data-[variant=inset]:has-[[data-active-route]_[data-layout=fixed]]:h-[calc(100svh-(var(--spacing)*4))]',
            )}
          >
            <AdminHeader />
            {children ?? <CachedRouteOutlet />}
          </SidebarInset>
        </SidebarProvider>
      </LayoutProvider>
    </SearchProvider>
  )
}
