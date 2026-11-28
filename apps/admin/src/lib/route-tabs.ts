import { sidebarData } from '@/components/layout/data/sidebar-data'
import { m } from '@/paraglide/messages.js'
import { type ElementType } from 'react'

export interface RouteTabMeta {
  readonly title: string
  readonly icon?: ElementType
}

const routeMetaMap = new Map<string, RouteTabMeta>()

for (const group of sidebarData.navGroups) {
  for (const item of group.items) {
    if (item.url) {
      routeMetaMap.set(String(item.url), { title: item.title, icon: item.icon })
    }
    if (item.items) {
      for (const sub of item.items) {
        routeMetaMap.set(String(sub.url), { title: sub.title, icon: sub.icon })
      }
    }
  }
}

const FALLBACK_TITLES: Record<string, string> = {
  '/': m.nav_overview(),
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
  return {
    title: FALLBACK_TITLES[key] ?? (key.split('/').filter(Boolean).pop() || m.nav_untitled()),
  }
}
