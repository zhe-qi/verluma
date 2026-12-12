import { readListSearch } from '@/lib/list-search'
import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/webhooks')({
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context, location }) => {
    void prefetchWebhooksPage(context.queryClient, location.search)
  },
})

function prefetchWebhooksPage(queryClient: QueryClient, search: unknown) {
  return queryClient
    .query(
      orpc.ops.listWebhookEvents.queryOptions({
        input: { page: 1, pageSize: 20, keyword: readListSearch(search).keyword },
      }),
    )
    .then(noop, noop)
}
