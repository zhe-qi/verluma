import { listPageInput, readListSearch, validateListSearch } from '@/lib/list-search'
import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/webhooks')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context, location }) => {
    void prefetchWebhooksPage(context.queryClient, location.search)
  },
})

function prefetchWebhooksPage(queryClient: QueryClient, search: unknown) {
  const filters = readListSearch(search)
  return queryClient
    .query(
      orpc.ops.listWebhookEvents.queryOptions({
        input: {
          ...listPageInput(filters),
          provider: filters.provider,
          status: filters.webhookStatus,
        },
      }),
    )
    .then(noop, noop)
}
