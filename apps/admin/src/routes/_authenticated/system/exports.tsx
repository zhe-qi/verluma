import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/exports')({
  beforeLoad: requireRoutePermission('export:read'),
  loader: ({ context }) => {
    void prefetchExportsPage(context.queryClient)
  },
})

function prefetchExportsPage(queryClient: QueryClient) {
  return queryClient
    .query(orpc.exports.list.queryOptions({ input: { page: 1, pageSize: 20 } }))
    .then(noop, noop)
}
