import { validateListSearch } from '@/lib/list-search'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchDictsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/dicts')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('dict:read'),
  loader: ({ context, location }) => {
    void prefetchDictsPage(context.queryClient, location.search)
  },
})
