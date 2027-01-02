import { getApprovalTabRoute } from '@/app/modules/approvals.gen'
import { getContextEngineTabRoute } from '@/app/modules/context-engine.gen'
import { getTabRouteId } from '@/app/routing/route-chunks'
import { normalizeTabKey, resolveTabMeta } from '@/app/routing/route-tabs'
import { evaluateUserPermission } from '@/components/can'
import { sidebarData } from '@/components/layout/data/sidebar-data'
import { filterNavGroups, flattenNavLeaves, normalizeNavPath } from '@/components/layout/navigation'
import { getHomePath } from '@/lib/home-path'
import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { createObjectStore } from '@/stores/object-store'
import { z } from 'zod'

import { useAuthStore } from './auth-store'

interface TabItem {
  readonly key: string
  readonly href: string
  readonly title: string
  readonly routeId: string
  readonly pinned: boolean
  readonly refreshVersion: number
  readonly pendingActivation?: boolean
  readonly activeOnly?: boolean
}

interface OpenTabInput {
  readonly key: string
  readonly href: string
  readonly title: string
  readonly routeId: string
  readonly pinned?: boolean
  readonly activeOnly?: boolean
}

interface TabsState {
  readonly tabs: readonly TabItem[]
  readonly activeKey: string
  readonly cacheEnabled: boolean
  readonly setCacheEnabled: (enabled: boolean) => void
  readonly restore: (pathname: string) => void
  readonly openTab: (tab: OpenTabInput) => void
  readonly closeTab: (key: string) => string | null
  readonly closeOtherTabs: (key: string) => void
  readonly closeLeftTabs: (key: string) => void
  readonly closeRightTabs: (key: string) => void
  readonly closeAllTabs: () => string
  readonly moveTab: (key: string, targetKey: string) => void
  readonly togglePinTab: (key: string) => void
  readonly refreshTab: (key: string) => void
  readonly reset: () => void
}

function homeTab(): TabItem {
  const key = getHomePath()
  return {
    key,
    href: key,
    title: resolveTabMeta(key).title,
    routeId: '/_authenticated' + key,
    pinned: true,
    pendingActivation: true,
    refreshVersion: 0,
  }
}

const TAB_CACHE_ENABLED_KEY = 'layout_tab_cache_enabled'
const TAB_CACHE_KEY = 'admin_tab_cache'
const TabCache = z.object({
  userId: z.string(),
  tabs: z.array(z.object({ href: z.string(), pinned: z.boolean() })),
})

function readTabCache() {
  const saved = getStoredValue(TAB_CACHE_KEY, 'sessionStorage')
  if (!saved) {
    return undefined
  }
  let data: unknown
  try {
    data = JSON.parse(saved)
  } catch {
    return undefined
  }
  return TabCache.safeParse(data).data
}

export const useTabsStore = createObjectStore<TabsState>((set, get) => ({
  tabs: [homeTab()],
  activeKey: getHomePath(),
  cacheEnabled: getStoredValue(TAB_CACHE_ENABLED_KEY) === 'true',

  setCacheEnabled: (enabled) => {
    setStoredValue(TAB_CACHE_ENABLED_KEY, String(enabled))
    set({ cacheEnabled: enabled })
  },

  restore: (pathname) => {
    const user = useAuthStore.getState().auth.user
    if (!get().cacheEnabled || !user) {
      return
    }
    const cached = readTabCache()
    if (!cached || cached.userId !== user.id) {
      return
    }

    // 恢复的标签尚未经过本轮路由守卫，按关联菜单的权限筛选。
    const visibleGroups = filterNavGroups(sidebarData.navGroups, user, import.meta.env.PROD)
    const allowedKeys = new Set(flattenNavLeaves(visibleGroups).map(({ leaf }) => String(leaf.url)))
    const tabs = new Map<string, TabItem>([[getHomePath(), homeTab()]])
    for (const { href, pinned } of cached.tabs) {
      const key = normalizeNavPath(href)
      const approvalTab = getApprovalTabRoute(key)
      const contextTab = getContextEngineTabRoute(key)
      if (contextTab && !evaluateUserPermission(user, contextTab.permission, 'all')) {
        continue
      }
      const routeId = approvalTab?.routeId ?? getTabRouteId(key)
      if (
        !routeId ||
        !allowedKeys.has(approvalTab?.parentPath ?? contextTab?.parentPath ?? key) ||
        tabs.has(key)
      ) {
        continue
      }
      tabs.set(key, {
        key,
        href,
        title: resolveTabMeta(key).title,
        routeId,
        pinned,
        refreshVersion: 0,
        pendingActivation: true,
        activeOnly: Boolean(approvalTab || contextTab),
      })
    }

    const activeKey = normalizeTabKey(pathname)
    set({ tabs: [...tabs.values()], activeKey: tabs.has(activeKey) ? activeKey : getHomePath() })
  },

  openTab: (input) =>
    set((state) => {
      const existing = state.tabs.find((item) => item.key === input.key)
      if (existing) {
        if (
          !existing.pendingActivation &&
          existing.href === input.href &&
          existing.routeId === input.routeId &&
          state.activeKey === input.key
        ) {
          return state
        }
        return {
          activeKey: input.key,
          tabs: state.tabs.map((item) =>
            item.key === input.key
              ? {
                  ...item,
                  href: input.href,
                  title: input.title,
                  routeId: input.routeId,
                  pendingActivation: false,
                  activeOnly: input.activeOnly,
                }
              : item,
          ),
        }
      }
      return {
        activeKey: input.key,
        tabs: [
          ...state.tabs,
          {
            key: input.key,
            href: input.href,
            title: input.title,
            routeId: input.routeId,
            pinned: input.pinned ?? input.key === getHomePath(),
            activeOnly: input.activeOnly,
            refreshVersion: 0,
          },
        ],
      }
    }),

  closeTab: (key) => {
    const state = get()
    const targetIndex = state.tabs.findIndex((item) => item.key === key)
    if (targetIndex === -1 || state.tabs[targetIndex]?.pinned) {
      return null
    }
    const nextTabs = state.tabs.filter((item) => item.key !== key)
    const fallbackTabs = nextTabs.length > 0 ? nextTabs : [homeTab()]
    let nextActiveHref: string | null = null
    let nextActiveKey = state.activeKey

    if (state.activeKey === key) {
      const candidate = nextTabs.at(targetIndex) ?? nextTabs.at(-1) ?? homeTab()
      nextActiveKey = candidate.key
      nextActiveHref = candidate.href
    }

    set({ tabs: fallbackTabs, activeKey: nextActiveKey })
    return nextActiveHref
  },

  closeOtherTabs: (key) =>
    set((state) => {
      const nextTabs = state.tabs.filter((item) => item.pinned || item.key === key)
      return {
        tabs: nextTabs.length > 0 ? nextTabs : [homeTab()],
        activeKey: nextTabs.some((item) => item.key === state.activeKey) ? state.activeKey : key,
      }
    }),

  closeLeftTabs: (key) =>
    set((state) => {
      const targetIndex = state.tabs.findIndex((item) => item.key === key)
      if (targetIndex <= 0) {
        return state
      }
      const nextTabs = state.tabs.filter((item, index) => index >= targetIndex || item.pinned)
      const activeStillExists = nextTabs.some((item) => item.key === state.activeKey)
      return {
        tabs: nextTabs,
        activeKey: activeStillExists ? state.activeKey : key,
      }
    }),

  closeRightTabs: (key) =>
    set((state) => {
      const targetIndex = state.tabs.findIndex((item) => item.key === key)
      if (targetIndex === -1) {
        return state
      }
      const nextTabs = state.tabs.filter((item, index) => index <= targetIndex || item.pinned)
      const activeStillExists = nextTabs.some((item) => item.key === state.activeKey)
      return {
        tabs: nextTabs,
        activeKey: activeStillExists ? state.activeKey : key,
      }
    }),

  closeAllTabs: () => {
    const pinnedTabs = get().tabs.filter((item) => item.pinned)
    const nextTabs = pinnedTabs.length > 0 ? pinnedTabs : [homeTab()]
    const target = nextTabs[0] ?? homeTab()
    set({ tabs: nextTabs, activeKey: target.key })
    return target.href
  },

  moveTab: (key, targetKey) =>
    set((state) => {
      const from = state.tabs.findIndex((tab) => tab.key === key)
      const to = state.tabs.findIndex((tab) => tab.key === targetKey)
      if (
        from <= 0 ||
        to <= 0 ||
        from === to ||
        state.tabs[from].pinned !== state.tabs[to].pinned
      ) {
        return state
      }
      const tabs = [...state.tabs]
      tabs.splice(from, 1)
      tabs.splice(to, 0, state.tabs[from])
      return { tabs }
    }),

  togglePinTab: (key) =>
    set((state) => {
      if (key === getHomePath()) {
        return state
      }
      const updated = state.tabs.map((item) =>
        item.key === key ? { ...item, pinned: !item.pinned } : item,
      )
      // 固定标签靠前排列，保持工作台顺序稳定
      const pinned = updated.filter((item) => item.pinned)
      const unpinned = updated.filter((item) => !item.pinned)
      return { tabs: [...pinned, ...unpinned] }
    }),

  refreshTab: (key) =>
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.key === key ? { ...item, refreshVersion: item.refreshVersion + 1 } : item,
      ),
    })),

  reset: () => set({ tabs: [homeTab()], activeKey: getHomePath() }),
}))

// 登录和权限刷新时同步固定首页，保留其他已打开的业务页。
useAuthStore.subscribe(() => {
  const home = homeTab()
  const { tabs, activeKey } = useTabsStore.getState()
  if (tabs[0]?.key === home.key) {
    return
  }
  const existing = tabs.find((tab) => tab.key === home.key)
  const previousHome = tabs.at(0)
  const keepDashboard = previousHome?.key === '/dashboard' && !previousHome.pendingActivation
  useTabsStore.setState({
    tabs: [
      existing ? { ...existing, pinned: true } : home,
      ...(keepDashboard ? [{ ...previousHome, pinned: false }] : []),
      ...tabs.slice(1).filter((tab) => tab.key !== home.key),
    ],
    activeKey: !keepDashboard && activeKey === previousHome?.key ? home.key : activeKey,
  })
})

useTabsStore.subscribe(({ cacheEnabled, tabs }, previous) => {
  // 首次读取账号后还需恢复该账号的标签缓存。
  if (tabs[0]?.key !== previous.tabs[0]?.key) {
    return
  }
  if (cacheEnabled === previous.cacheEnabled && tabs === previous.tabs) {
    return
  }
  const user = useAuthStore.getState().auth.user
  if (!cacheEnabled || !user || tabs.length === 1) {
    removeStoredValue(TAB_CACHE_KEY, 'sessionStorage')
    return
  }
  const entries = tabs.slice(1).map(({ href, pinned }) => ({ href, pinned }))
  setStoredValue(
    TAB_CACHE_KEY,
    JSON.stringify({ userId: user.id, tabs: entries }),
    'sessionStorage',
  )
})
