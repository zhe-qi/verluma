import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { prefetchOpsStats } from '@/app/modules/ops.gen'
import { dashboardCapabilities, workbenchRequests } from '@/features/dashboard/workbench-data'
import { readDefaultSavedUsersView } from '@/features/system/users/saved-views'
import { dictQueryOptions } from '@/lib/dict-query'
import { listPageInput, readListSearch, usersPageInput } from '@/lib/list-search'
import { orpc } from '@/lib/orpc'
import { RECORD_STATUS_DICT_CODE } from '@/lib/record-status'
import { useAuthStore } from '@/stores/auth-store'
import { type QueryClient, noop } from '@tanstack/react-query'

import { WorkbenchProjectionSchema } from '@verluma/contract'

/** 页面代码与当前定义并行加载，统计只预取已授权的范围和周期。 */
export async function prefetchDashboardPage(queryClient: QueryClient) {
  const user = useAuthStore.getState().auth.user
  if (!user) {
    return
  }
  const view = await queryClient.query(orpc.dashboard.workbench.queryOptions()).catch(noop)
  if (!view || user !== useAuthStore.getState().auth.user) {
    return
  }
  const definition = WorkbenchProjectionSchema.safeParse(view.definition)
  if (!definition.success) {
    return
  }
  const needs = workbenchRequests(definition.data, dashboardCapabilities(user))
  if (needs.charts) {
    void import('@/features/dashboard/dashboard-charts').then(noop, noop)
  }
  await Promise.all([
    ...[...needs.personal].map((range) =>
      queryClient
        .query(orpc.dashboard.overview.queryOptions({ input: { range } }))
        .then(noop, noop),
    ),
    ...[...needs.audit].map((range) =>
      queryClient
        .query(orpc.dashboard.auditStats.queryOptions({ input: { range } }))
        .then(noop, noop),
    ),
    ...[...needs.ops].map((range) => prefetchOpsStats(queryClient, range)),
  ])
}

/**
 * 已认证子路由在点击链接或以其他方式导航时运行 `loader`。
 * `defaultPreload: false` 关闭了悬停或聚焦链接时的 loader 预热。
 * loader 发起请求后立即返回，让导航提交，首屏请求与 React.lazy 加载页面 chunk 并行。
 * 请求失败时由 QueryCache 统一处理，预热 Promise 仍正常结束。
 */
export function prefetchUsersPage(queryClient: QueryClient, search?: unknown) {
  const view = readDefaultSavedUsersView(useAuthStore.getState().auth.user?.id)
  const filters = readListSearch(search, view)
  const input = usersPageInput(filters, departmentsInstalled)
  return Promise.all([
    queryClient.query(orpc.users.list.queryOptions({ input })).then(noop, noop),
    queryClient.query(dictQueryOptions(RECORD_STATUS_DICT_CODE)).then(noop, noop),
  ])
}

export function prefetchAuditLogsPage(queryClient: QueryClient, search?: unknown) {
  const filters = readListSearch(search)
  const input = listPageInput(filters)
  if (filters.tab === 'login') {
    return queryClient
      .query(
        orpc.auditLogs.listLoginLogs.queryOptions({
          input: { ...input, eventType: filters.eventType, status: filters.loginStatus },
        }),
      )
      .then(noop, noop)
  }
  return queryClient.query(orpc.auditLogs.list.queryOptions({ input })).then(noop, noop)
}

export function prefetchDictsPage(queryClient: QueryClient, search?: unknown) {
  return queryClient
    .query(orpc.dicts.list.queryOptions({ input: listPageInput(readListSearch(search)) }))
    .then(noop, noop)
}

export function prefetchParamsPage(queryClient: QueryClient, search?: unknown) {
  return queryClient
    .query(orpc.params.list.queryOptions({ input: listPageInput(readListSearch(search)) }))
    .then(noop, noop)
}

export function prefetchResourcesPage(queryClient: QueryClient, search?: unknown) {
  return queryClient
    .query(orpc.resources.list.queryOptions({ input: listPageInput(readListSearch(search)) }))
    .then(noop, noop)
}

export function prefetchRolesPage(queryClient: QueryClient, search?: unknown) {
  return queryClient
    .query(orpc.roles.list.queryOptions({ input: listPageInput(readListSearch(search)) }))
    .then(noop, noop)
}

export function prefetchNoticesPage(queryClient: QueryClient, search?: unknown) {
  const filters = readListSearch(search)
  return queryClient
    .query(
      orpc.notices.list.queryOptions({
        input: {
          ...listPageInput(filters),
          noticeType: filters.noticeType,
          status: filters.noticeStatus,
        },
      }),
    )
    .then(noop, noop)
}
