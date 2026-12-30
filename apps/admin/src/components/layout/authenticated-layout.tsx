import { useAdminSseStream } from '@/app/events/sse'
import { AiAssistantDrawer, clearAiQueries } from '@/app/modules/ai.gen'
import { clearOpsDashboardQueries } from '@/app/modules/ops.gen'
import { getRouteComponent } from '@/app/routing/route-chunks'
import { normalizeTabKey, resolveTabMeta } from '@/app/routing/route-tabs'
import { canUseOptionalAction } from '@/components/can'
import { AdminShell } from '@/components/layout/admin-shell'
import { getLayoutCapabilities } from '@/components/layout/layout-capabilities'
import { RouteProgressSignal } from '@/components/navigation-progress'
import { RouteFallback } from '@/components/shells/route-fallback'
import { SidebarProvider } from '@/components/ui/sidebar'
import { LayoutProvider, useLayout } from '@/context/layout-provider'
import { SearchProvider } from '@/context/search-provider'
import { SettingsModalHost } from '@/features/settings/settings-modal-host'
import { appHotkeys, readCustomHotkeys, saveCustomHotkeys } from '@/lib/app-hotkeys'
import { getRequestErrorStatus } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { getStoredValue } from '@/lib/storage'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { AppHotkeysProvider } from '@tanstack/react-hotkeys'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Outlet, useLocation, useMatches } from '@tanstack/react-router'
import { Activity, Suspense, useEffect, useLayoutEffect, useState, type CSSProperties } from 'react'

interface AuthenticatedLayoutProps {
  readonly children?: React.ReactNode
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
  const standalonePage = activeChildMatch?.staticData.standalonePage
  const activeOnly = Boolean(standalonePage || activeChildMatch?.staticData.activeOnly)
  const currentTitle =
    standalonePage?.title() ?? (currentKey ? resolveTabMeta(currentKey).title : '')
  const currentRouteId = activeChildMatch?.routeId ?? ''
  const locationKey = normalizeTabKey(location.pathname)
  const currentHref = locationKey === currentKey ? location.href : (matchedPathname ?? '')

  useEffect(() => {
    if (!isAuthenticated || !currentRouteId || !currentKey || currentKey === '/settings') {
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
      activeOnly,
    })
  }, [
    isAuthenticated,
    currentKey,
    currentRouteId,
    currentTitle,
    currentHref,
    locationKey,
    openTab,
    activeOnly,
  ])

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
          pinned: currentKey === tabs[0]?.key,
          activeOnly,
          refreshVersion: 0,
        },
      ]
  return (
    <>
      {effectiveTabs.map((tab) => {
        // 路由提交时直接显示目标页，标签信息由 effect 同步到 store。
        const isActive = tab.key === currentKey
        // 固定首页和恢复的标签首次激活后才缓存，依赖当前路由参数的页面只在激活时挂载。
        if (!isActive && (tab.pendingActivation || tab.activeOnly)) {
          return null
        }
        const RouteComponent = getRouteComponent(tab.routeId)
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
        // Activity 隐藏时会延后提交子树的属性更新。由外层同步标记当前页，避免隐藏表格继续锁定外壳高度。
        return (
          <div
            key={`${tab.key}-${tab.refreshVersion}`}
            data-active-route={activeAttr}
            hidden={!isActive}
            className="flex min-h-0 flex-1 flex-col"
          >
            <Activity name={tab.key} mode={isActive ? 'visible' : 'hidden'}>
              <Suspense
                fallback={
                  <>
                    <RouteProgressSignal />
                    <div className="flex min-h-0 flex-1 flex-col">
                      <RouteFallback routeId={tab.routeId} />
                    </div>
                  </>
                }
              >
                <div className="route-content flex min-h-0 flex-1 flex-col">
                  <RouteComponent />
                </div>
              </Suspense>
            </Activity>
          </div>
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

function LayoutSidebarBridge({
  defaultOpen,
  children,
}: {
  readonly defaultOpen: boolean
  readonly children: React.ReactNode
}) {
  const { layoutMode } = useLayout()
  const { supportsSidebarCollapse } = getLayoutCapabilities(layoutMode)
  const assistantWidth = useAiAssistantStore((state) => state.width)

  return (
    <SidebarProvider
      defaultOpen={defaultOpen}
      enableDesktopShortcut={supportsSidebarCollapse}
      style={{ '--ai-panel-width': `min(${assistantWidth}px, 50dvw)` } as CSSProperties}
      className="flex-col has-[[data-ai-dock]]:[--ai-drawer-width:var(--ai-panel-width)] lg:flex-row [&>[data-slot=admin-shell]]:min-w-0 [&>[data-slot=admin-shell]]:flex-1"
    >
      <AdminShell>{children}</AdminShell>
      <AiAssistantDrawer />
      <SettingsModalHost />
    </SidebarProvider>
  )
}

// 登录路由只在首次进入时读取主体。保持这份查询活跃，使 403 触发的失效真正重查权限。
function useAccessRefresh() {
  const queryClient = useQueryClient()
  const id = useAuthStore((state) => state.auth.user?.id)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    // 恢复页面时会话可能临近闲置期限，首次真实交互也要报告。
    let last = Number.NEGATIVE_INFINITY
    function recordActivity(event: Event) {
      const now = performance.now()
      if (!event.isTrusted || document.hidden || now - last < 45_000) {
        return
      }
      last = now
      // 只随真实交互报告，长表单编辑也可续期。轮询、SSE 及页面挂起不产生保活请求。
      void orpcClient.auth
        .me(undefined, { signal, context: { activity: true } })
        .catch((error: unknown) => {
          if (!signal.aborted && getRequestErrorStatus(error) === 401) {
            void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
          }
        })
    }
    for (const event of ['keydown', 'pointerdown', 'wheel', 'input']) {
      window.addEventListener(event, recordActivity, { capture: true, passive: true, signal })
    }
    return () => controller.abort()
  }, [id, queryClient])
  const profile = useQuery({
    ...orpc.auth.me.queryOptions(),
    enabled: Boolean(id) && queryClient.getQueryData(orpc.auth.me.queryKey()) !== undefined,
    refetchOnMount: false,
  })
  useEffect(() => {
    const auth = useAuthStore.getState().auth
    if (
      profile.isFetchedAfterMount &&
      profile.isSuccess &&
      profile.data.user.id === auth.user?.id
    ) {
      auth.setProfile(profile.data)
    }
  }, [profile.data, profile.isFetchedAfterMount, profile.isSuccess])
  useLayoutEffect(
    () =>
      useAuthStore.subscribe(({ auth }, previous) => {
        const user = auth.user
        if (authAccessKey(user) === authAccessKey(previous.auth.user)) {
          return
        }
        // 删除查询也会取消在途请求，防止旧身份的响应填回新会话。
        queryClient.removeQueries({ queryKey: orpc.dashboard.key() })
        clearOpsDashboardQueries(queryClient)
        clearAiQueries(queryClient)
        const assistant = useAiAssistantStore.getState()
        if (user?.id !== previous.auth.user?.id || !canUseOptionalAction(user, 'ai:use')) {
          assistant.reset()
        } else if (assistant.historyId !== undefined) {
          // 业务权限变化时丢弃旧流及回执，按当前权限重新加载同一会话。
          assistant.selectConversation(assistant.activeConversationId)
        }
      }),
    [queryClient],
  )
}

export function AuthenticatedLayout({ children }: AuthenticatedLayoutProps) {
  const defaultOpen = getStoredValue('sidebar_state') !== 'false'
  const [customHotkeys] = useState(readCustomHotkeys)
  useAccessRefresh()
  useAdminSseStream()

  return (
    <LayoutProvider>
      <AppHotkeysProvider
        appHotkeys={appHotkeys}
        customHotkeys={customHotkeys}
        onCustomHotkeysChange={saveCustomHotkeys}
      >
        <SearchProvider>
          <LayoutSidebarBridge defaultOpen={defaultOpen}>
            {children ?? <CachedRouteOutlet />}
          </LayoutSidebarBridge>
        </SearchProvider>
      </AppHotkeysProvider>
    </LayoutProvider>
  )
}
