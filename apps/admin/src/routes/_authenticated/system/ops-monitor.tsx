import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/ops-monitor')({
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context }) => {
    void prefetchOpsMonitorPage(context.queryClient)
  },
})

function prefetchOpsMonitorPage(queryClient: QueryClient) {
  return Promise.all([
    queryClient.query(orpc.ops.runtimeStatus.queryOptions()).then(noop, noop),
    queryClient.query(orpc.ops.cacheOverview.queryOptions()).then(noop, noop),
  ])
}
