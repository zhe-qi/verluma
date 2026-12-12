import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchRolesPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/roles')({
  beforeLoad: requireRoutePermission('role:read'),
  loader: ({ context, location }) => {
    void prefetchRolesPage(context.queryClient, location.search)
  },
})
