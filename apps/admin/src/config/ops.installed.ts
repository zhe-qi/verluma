import type { ListRouteShellConfig } from '@/components/shells/route-shell-manifest'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, noop, type QueryClient, useQuery } from '@tanstack/react-query'
import { RefreshCw, ShieldCheck } from 'lucide-react'

import type { DashboardRange } from '@verluma/contract'

export const shells = {
  '/_authenticated/system/webhooks': {
    tableView: 'webhooks',
    search: { placeholder: m.webhooks_search_placeholder, className: 'sm:w-96' },
    selects: [
      { key: 'status', allLabel: m.webhooks_all_statuses },
      { key: 'provider', allLabel: m.webhooks_all_providers },
    ],
    actions: [
      {
        key: 'refresh',
        label: m.webhooks_refresh,
        icon: RefreshCw,
        variant: 'outline',
      },
      {
        key: 'reconcile',
        label: m.webhooks_reconcile,
        icon: ShieldCheck,
        permission: 'ops:write',
      },
    ],
    columns: [
      { id: 'provider', label: m.webhooks_col_provider, className: 'w-28 text-center' },
      { id: 'merchantAccount', label: m.webhooks_col_merchant, className: 'w-44' },
      { id: 'eventId', label: m.webhooks_col_event_id, className: 'w-56' },
      { id: 'status', label: m.webhooks_col_status, className: 'w-24 text-center' },
      { id: 'attempts', label: m.webhooks_col_attempts, className: 'w-24 text-end' },
      { id: 'lastError', label: m.webhooks_col_last_error, className: 'w-64' },
      { id: 'receivedAt', label: m.webhooks_col_received_at, className: 'w-[168px] text-center' },
      { id: 'processedAt', label: m.webhooks_col_processed_at, className: 'w-[168px] text-center' },
      { id: 'actions', label: m.webhooks_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },
} satisfies Record<string, ListRouteShellConfig>

export { OpsMonitorRouteFallback } from '@/features/system/ops-monitor/route-fallback'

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
