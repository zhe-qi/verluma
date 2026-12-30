import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchRolesPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/roles')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('role:read'),
  loader: ({ context }) => context.prefetch(prefetchRolesPage),
})
