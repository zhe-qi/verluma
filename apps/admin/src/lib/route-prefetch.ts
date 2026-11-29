import { dictQueryOptions } from '@/lib/dict-query'
import { orpc } from '@/lib/orpc'
import { RECORD_STATUS_DICT_CODE } from '@/lib/record-status'
import type { QueryClient } from '@tanstack/react-query'

// 与 useListPagination 的默认值保持一致：路由预热只需要覆盖首屏默认查询
const FIRST_PAGE = { page: 1, pageSize: 10 } as const

/**
 * 路由级数据预热：供 `/_authenticated/*` 的 `loader` 调用。
 * `defaultPreload: 'intent'` 会在 hover/focus 链接时触发 loader，
 * 让列表首屏请求与页面 chunk 并行，避免挂载后才发起请求的二次瀑布。
 * 这里刻意不 await，导航不会被数据请求阻塞；命中缓存时组件直接渲染表格。
 */
export function prefetchUsersPage(queryClient: QueryClient) {
  return Promise.all([
    queryClient.prefetchQuery(orpc.users.list.queryOptions({ input: FIRST_PAGE })),
    queryClient.prefetchQuery(dictQueryOptions(RECORD_STATUS_DICT_CODE)),
  ])
}

export function prefetchAuditLogsPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.auditLogs.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchDepartmentsPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.departments.listLevel.queryOptions({ input: {} }))
}

export function prefetchDictsPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.dicts.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchParamsPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.params.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchResourcesPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.resources.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchRolesPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.roles.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchSessionsPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.sessions.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchExportsPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.exports.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchNoticesPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.notices.list.queryOptions({ input: FIRST_PAGE }))
}

export function prefetchOpsMonitorPage(queryClient: QueryClient) {
  return Promise.all([
    queryClient.prefetchQuery(orpc.ops.runtimeStatus.queryOptions()),
    queryClient.prefetchQuery(orpc.ops.cacheOverview.queryOptions()),
  ])
}

export function prefetchWebhooksPage(queryClient: QueryClient) {
  return queryClient.prefetchQuery(orpc.ops.listWebhookEvents.queryOptions({ input: FIRST_PAGE }))
}
