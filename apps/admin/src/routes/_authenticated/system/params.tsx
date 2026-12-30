import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchParamsPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/params')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('param:read'),
  loader: ({ context }) => context.prefetch(prefetchParamsPage),
})
