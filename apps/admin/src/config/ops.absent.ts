import type { QueryClient } from '@tanstack/react-query'

import type { DashboardOpsStatsOutput, DashboardRange } from '@verluma/contract'

export const shells = {}

export const OpsMonitorRouteFallback = () => null
export function useOpsStats(
  _range: DashboardRange,
  _enabled: boolean,
): {
  data?: DashboardOpsStatsOutput
  isError: boolean
  isLoading: boolean
  refetch: () => Promise<void>
} {
  return { isError: false, isLoading: false, refetch: () => Promise.resolve() }
}

export function prefetchOpsStats(_queryClient: QueryClient, _range: DashboardRange): Promise<void> {
  return Promise.resolve()
}
