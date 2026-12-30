import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchNoticesPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/notices')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('notice:read'),
  loader: ({ context }) => context.prefetch(prefetchNoticesPage),
})
