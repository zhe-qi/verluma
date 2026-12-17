import { validateListSearch } from '@/lib/list-search'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchResourcesPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/resources')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('resource:read'),
  loader: ({ context, location }) => {
    void prefetchResourcesPage(context.queryClient, location.search)
  },
})
