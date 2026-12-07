import type { DashboardOpsStatsOutput, DashboardRange } from '@verluma/contract'

export const shells = {}

export const OpsMonitorRouteFallback = () => null
export function useOpsStats(
  _range: DashboardRange,
  _enabled: boolean,
): { data?: DashboardOpsStatsOutput; isError: boolean; isLoading: boolean; refetch: () => void } {
  return { isError: false, isLoading: false, refetch: () => {} }
}
