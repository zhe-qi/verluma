import { requireRoutePermission } from '@/app/routing/route-guard'
import { orpc } from '@/lib/orpc'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/ops-monitor')({
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context }) => context.prefetch(prefetchOpsMonitorPage),
})

function prefetchOpsMonitorPage(queryClient: QueryClient) {
  return Promise.all([
    queryClient.query(orpc.ops.runtimeStatus.queryOptions()).then(noop, noop),
    queryClient.query(orpc.ops.cacheOverview.queryOptions()).then(noop, noop),
  ])
}
