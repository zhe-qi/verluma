import { getApprovalTabRoute } from '@/app/modules/approvals.gen'
import { getContextEngineTabRoute } from '@/app/modules/context-engine.gen'
import { sidebarData } from '@/components/layout/data/sidebar-data'
import { flattenNavLeaves } from '@/components/layout/navigation'
import { m } from '@/paraglide/messages.js'
import { type ElementType } from 'react'

declare module '@tanstack/react-router' {
  interface HistoryState {
    tabCloseRequest?: string
  }

  interface StaticDataRouteOption {
    /** 含未保存草稿或一次性凭据的页面，仅在该标签激活时挂载。 */
    activeOnly?: boolean
    standalonePage?: {
      parentPath: string
      title: () => string
    }
  }
}

export interface RouteTabMeta {
  readonly title: string
  readonly icon?: ElementType
}

const routeMetaMap = new Map<string, RouteTabMeta>()

for (const { leaf } of flattenNavLeaves(sidebarData.navGroups)) {
  routeMetaMap.set(String(leaf.url), { title: leaf.title, icon: leaf.icon })
}

const FALLBACK_TITLES: Record<string, string> = {
  '/settings': m.nav_preferences(),
}

export function normalizeTabKey(pathname: string): string {
  if (!pathname || pathname === '/') {
    return '/'
  }
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

export function resolveTabMeta(pathname: string): RouteTabMeta {
  const key = normalizeTabKey(pathname)
  const matched = routeMetaMap.get(key)
  if (matched) {
    return matched
  }
  const standalone = getApprovalTabRoute(key) ?? getContextEngineTabRoute(key)
  if (standalone) {
    return { title: standalone.title(), icon: standalone.icon }
  }
  return {
    title: FALLBACK_TITLES[key] ?? (key.split('/').filter(Boolean).pop() || m.nav_untitled()),
  }
}
