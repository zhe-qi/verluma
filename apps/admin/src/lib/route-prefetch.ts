import { canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { installed as departmentsInstalled } from '@/config/departments.gen'
import { prefetchOpsStats } from '@/config/ops.gen'
import { readDefaultSavedUsersView } from '@/features/system/users/saved-views'
import { dictQueryOptions } from '@/lib/dict-query'
import { orpc } from '@/lib/orpc'
import { RECORD_STATUS_DICT_CODE } from '@/lib/record-status'
import { useAuthStore } from '@/stores/auth-store'
import { type QueryClient, noop } from '@tanstack/react-query'

// 与 useListPagination 的默认值保持一致：路由预热只需要覆盖首屏默认查询
const FIRST_PAGE = { page: 1, pageSize: 20 } as const
const DEFAULT_DASHBOARD_RANGE = '30d' as const

/**
 * 预热仪表盘首屏数据（与 Dashboard JS chunk 并行加载）。
 */
export function prefetchDashboardPage(queryClient: QueryClient) {
  const user = useAuthStore.getState().auth.user
  const tasks: Promise<unknown>[] = [
    queryClient
      .query(orpc.dashboard.overview.queryOptions({ input: { range: DEFAULT_DASHBOARD_RANGE } }))
      .then(noop, noop),
  ]
  if (evaluateUserPermission(user, 'audit:read')) {
    tasks.push(
      queryClient
        .query(
          orpc.dashboard.auditStats.queryOptions({ input: { range: DEFAULT_DASHBOARD_RANGE } }),
        )
        .then(noop, noop),
    )
  }
  if (canUseOptionalAction(user, 'ops:read')) {
    tasks.push(prefetchOpsStats(queryClient, DEFAULT_DASHBOARD_RANGE))
  }
  return Promise.all(tasks)
}

/**
 * 已认证子路由在点击链接或以其他方式导航时运行 `loader`。
 * `defaultPreload: false` 关闭了悬停或聚焦链接时的 loader 预热。
 * loader 发起请求后立即返回，让导航提交，首屏请求与 React.lazy 加载页面 chunk 并行。
 * 请求失败时由 QueryCache 统一处理，预热 Promise 仍正常结束。
 */
export function prefetchUsersPage(queryClient: QueryClient) {
  const view = readDefaultSavedUsersView(useAuthStore.getState().auth.user?.id)
  const input = {
    ...FIRST_PAGE,
    ...(view?.status ? { status: view.status } : {}),
    ...(departmentsInstalled && view?.departmentId ? { departmentId: view.departmentId } : {}),
  }
  return Promise.all([
    queryClient.query(orpc.users.list.queryOptions({ input })).then(noop, noop),
    queryClient.query(dictQueryOptions(RECORD_STATUS_DICT_CODE)).then(noop, noop),
  ])
}

export function prefetchAuditLogsPage(queryClient: QueryClient) {
  return queryClient.query(orpc.auditLogs.list.queryOptions({ input: FIRST_PAGE })).then(noop, noop)
}

export function prefetchDictsPage(queryClient: QueryClient) {
  return queryClient.query(orpc.dicts.list.queryOptions({ input: FIRST_PAGE })).then(noop, noop)
}

export function prefetchParamsPage(queryClient: QueryClient) {
  return queryClient.query(orpc.params.list.queryOptions({ input: FIRST_PAGE })).then(noop, noop)
}

export function prefetchResourcesPage(queryClient: QueryClient) {
  return queryClient.query(orpc.resources.list.queryOptions({ input: FIRST_PAGE })).then(noop, noop)
}

export function prefetchRolesPage(queryClient: QueryClient) {
  return queryClient.query(orpc.roles.list.queryOptions({ input: FIRST_PAGE })).then(noop, noop)
}

export function prefetchNoticesPage(queryClient: QueryClient) {
  return queryClient.query(orpc.notices.list.queryOptions({ input: FIRST_PAGE })).then(noop, noop)
}
