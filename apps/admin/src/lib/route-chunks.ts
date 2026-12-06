import { preloadSettingsModal } from '@/features/settings/settings-modal-host'
import { normalizeTabKey } from '@/lib/route-tabs'
import { type ComponentType, lazy, type LazyExoticComponent } from 'react'

type RouteModuleLoader = () => Promise<{ default: ComponentType }>

/**
 * 已认证路由的懒加载注册表（单一真理源）：
 * - 供 `CachedRouteOutlet` 搭配 React 19 `<Activity>` 渲染并缓存标签页；
 * - 供侧边栏/快捷入口在 hover/focus 时仅预加载 JS chunk，不触发任何业务接口请求。
 */
const ROUTE_LOADERS = {
  '/_authenticated/': () =>
    import('@/features/dashboard').then((mod) => ({ default: mod.Dashboard })),
  '/_authenticated/example': () =>
    import('@/features/_example').then((mod) => ({ default: mod.ExampleCrudPage })),
  '/_authenticated/audit/ai': () =>
    import('@/features/ai-audit').then((mod) => ({ default: mod.AiAuditPage })),
  '/_authenticated/system/audit-logs': () =>
    import('@/features/system/audit-logs').then((mod) => ({ default: mod.AuditLogsPage })),
  '/_authenticated/system/departments': () =>
    import('@/features/system/departments').then((mod) => ({ default: mod.DepartmentsPage })),
  '/_authenticated/system/dicts': () =>
    import('@/features/system/dicts').then((mod) => ({ default: mod.DictsPage })),
  '/_authenticated/system/exports': () =>
    import('@/features/system/exports').then((mod) => ({ default: mod.ExportsPage })),
  '/_authenticated/system/notices': () =>
    import('@/features/system/notices').then((mod) => ({ default: mod.NoticesPage })),
  '/_authenticated/system/ops-monitor': () =>
    import('@/features/system/ops-monitor').then((mod) => ({ default: mod.OpsMonitorPage })),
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
  '/_authenticated/system/webhooks': () =>
    import('@/features/system/webhooks').then((mod) => ({ default: mod.WebhooksPage })),
} as const satisfies Record<string, RouteModuleLoader>

export type AuthenticatedRouteId = keyof typeof ROUTE_LOADERS

const PATHNAME_TO_ROUTE_ID: Partial<Record<string, AuthenticatedRouteId>> = {
  '/': '/_authenticated/',
  '/example': '/_authenticated/example',
  '/audit/ai': '/_authenticated/audit/ai',
  '/system/audit-logs': '/_authenticated/system/audit-logs',
  '/system/departments': '/_authenticated/system/departments',
  '/system/dicts': '/_authenticated/system/dicts',
  '/system/exports': '/_authenticated/system/exports',
  '/system/notices': '/_authenticated/system/notices',
  '/system/ops-monitor': '/_authenticated/system/ops-monitor',
  '/system/params': '/_authenticated/system/params',
  '/system/resources': '/_authenticated/system/resources',
  '/system/roles': '/_authenticated/system/roles',
  '/system/sessions': '/_authenticated/system/sessions',
  '/system/users': '/_authenticated/system/users',
  '/system/webhooks': '/_authenticated/system/webhooks',
}

export function getTabRouteId(key: string): AuthenticatedRouteId | undefined {
  return Object.hasOwn(PATHNAME_TO_ROUTE_ID, key) ? PATHNAME_TO_ROUTE_ID[key] : undefined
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
  void ROUTE_LOADERS[routeId]().catch(() => {
    preloadedRouteIds.delete(routeId)
  })
}
