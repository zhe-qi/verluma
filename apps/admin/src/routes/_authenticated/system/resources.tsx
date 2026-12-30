import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchResourcesPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/resources')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('resource:read'),
  loader: ({ context }) => context.prefetch(prefetchResourcesPage),
})
