import { NoticesPage } from '@/features/system/notices'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchNoticesPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/notices')({
  beforeLoad: requireRoutePermission('notice:read'),
  loader: ({ context }) => {
    void prefetchNoticesPage(context.queryClient)
  },
  component: NoticesPage,
})
