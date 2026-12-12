import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchNoticesPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/notices')({
  beforeLoad: requireRoutePermission('notice:read'),
  loader: ({ context, location }) => {
    void prefetchNoticesPage(context.queryClient, location.search)
  },
})
