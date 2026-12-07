import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/webhooks')({
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context }) => {
    void prefetchWebhooksPage(context.queryClient)
  },
})

function prefetchWebhooksPage(queryClient: QueryClient) {
  return queryClient
    .query(orpc.ops.listWebhookEvents.queryOptions({ input: { page: 1, pageSize: 20 } }))
    .then(noop, noop)
}
