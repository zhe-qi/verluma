import { preloadSettingsModal } from '@/features/settings/settings-modal-host'
import { normalizeTabKey } from '@/lib/route-tabs'
import type { FileRoutesByFullPath, FileRoutesById } from '@/routeTree.gen'
import { type ComponentType, lazy, type LazyExoticComponent } from 'react'

export type AuthenticatedRouteId = Extract<keyof FileRoutesById, `/_authenticated/${string}`>
export type OptionalRouteLoaders = Partial<Record<AuthenticatedRouteId, RouteModuleLoader>>
type RouteModuleLoader = () => Promise<{ default: ComponentType }>

/**
 * 已认证路由的懒加载注册表（单一真理源）：
 * - 供 `CachedRouteOutlet` 搭配 React 19 `<Activity>` 渲染并缓存标签页；
 * - 供侧边栏/快捷入口在 hover/focus 时仅预加载 JS chunk，不触发任何业务接口请求。
 */
const optionalLoaders = import.meta.glob<OptionalRouteLoaders>('../features/**/route-loaders.ts', {
  eager: true,
  import: 'routeLoaders',
})
const ROUTE_LOADERS: OptionalRouteLoaders = {
  ...Object.fromEntries(Object.values(optionalLoaders).flatMap(Object.entries)),
  '/_authenticated/': () =>
    import('@/features/dashboard').then((mod) => ({ default: mod.Dashboard })),
  '/_authenticated/example': () =>
    import('@/features/_example').then((mod) => ({ default: mod.ExampleCrudPage })),
  '/_authenticated/system/audit-logs': () =>
    import('@/features/system/audit-logs').then((mod) => ({ default: mod.AuditLogsPage })),
  '/_authenticated/system/dicts': () =>
    import('@/features/system/dicts').then((mod) => ({ default: mod.DictsPage })),
  '/_authenticated/system/notices': () =>
    import('@/features/system/notices').then((mod) => ({ default: mod.NoticesPage })),
  '/_authenticated/system/params': () =>
    import('@/features/system/params').then((mod) => ({ default: mod.ParamsPage })),
  '/_authenticated/system/resources': () =>
    import('@/features/system/resources').then((mod) => ({ default: mod.ResourcesPage })),
  '/_authenticated/system/roles': () =>
    import('@/features/system/roles').then((mod) => ({ default: mod.RolesPage })),
  '/_authenticated/system/sessions': () =>
    import('@/features/system/sessions').then((mod) => ({ default: mod.SessionsPage })),
  '/_authenticated/system/users': () =>
    import('@/features/system/users').then((mod) => ({ default: mod.UsersPage })),
}

const PATHNAME_TO_ROUTE_ID = new Map(
  (Object.keys(ROUTE_LOADERS) as AuthenticatedRouteId[]).map((id) => [
    id.slice('/_authenticated'.length),
    id,
  ]),
)

export function getTabRouteId(key: string): AuthenticatedRouteId | undefined {
  return PATHNAME_TO_ROUTE_ID.get(key)
}

const ROUTE_COMPONENTS: Record<
  AuthenticatedRouteId,
  LazyExoticComponent<ComponentType>
> = Object.fromEntries(
  (Object.entries(ROUTE_LOADERS) as [AuthenticatedRouteId, RouteModuleLoader][]).map(
    ([routeId, loader]) => [routeId, lazy(loader)],
  ),
) as Record<AuthenticatedRouteId, LazyExoticComponent<ComponentType>>

export function getRouteComponent(routeId: string): LazyExoticComponent<ComponentType> | undefined {
  if (Object.hasOwn(ROUTE_COMPONENTS, routeId)) {
    return ROUTE_COMPONENTS[routeId as AuthenticatedRouteId]
  }
  return undefined
}

const preloadedRouteIds = new Set<AuthenticatedRouteId>()

/**
 * 按菜单路径静默预加载页面 JS chunk（幂等、仅加载脚本、不发任何业务 API）。
 * 若因弱网失败则清除记录，点击跳转时仍可重新拉取。
 */
export function preloadRouteChunk(href: string | undefined) {
  if (!href) {
    return
  }
  const pathname = href.split('?')[0] ?? ''
  const key = normalizeTabKey(pathname)
  if (key === '/settings') {
    preloadSettingsModal()
    return
  }
  const routeId = getTabRouteId(key)
  if (!routeId || preloadedRouteIds.has(routeId)) {
    return
  }
  preloadedRouteIds.add(routeId)
  void ROUTE_LOADERS[routeId]?.().catch(() => {
    preloadedRouteIds.delete(routeId)
  })
}

export function isInstalledPage(path: string): path is keyof FileRoutesByFullPath {
  return PATHNAME_TO_ROUTE_ID.has(path)
}
