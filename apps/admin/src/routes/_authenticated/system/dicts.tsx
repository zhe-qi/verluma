import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchDictsPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/dicts')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('dict:read'),
  loader: ({ context }) => context.prefetch(prefetchDictsPage),
})
