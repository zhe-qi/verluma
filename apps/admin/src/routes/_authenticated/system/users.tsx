import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchUsersPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/users')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('user:read'),
  loader: ({ context }) => context.prefetch(prefetchUsersPage),
})
