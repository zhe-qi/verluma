import { orpc } from '@/lib/orpc'
import { keepPreviousData, noop, type QueryClient, useQuery } from '@tanstack/react-query'

import type { DashboardRange } from '@verluma/contract'

export function useOpsStats(range: DashboardRange, enabled: boolean) {
  return useQuery({
    ...orpc.ops.dashboardStats.queryOptions({ input: { range } }),
    enabled,
    placeholderData: keepPreviousData,
  })
}

export function prefetchOpsStats(queryClient: QueryClient, range: DashboardRange) {
  return queryClient
    .query(orpc.ops.dashboardStats.queryOptions({ input: { range } }))
    .then(noop, noop)
}
