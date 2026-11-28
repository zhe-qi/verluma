import { ResourcesPage } from '@/features/system/resources'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchResourcesPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/resources')({
  beforeLoad: requireRoutePermission('resource:read'),
  loader: ({ context }) => {
    void prefetchResourcesPage(context.queryClient)
  },
  component: ResourcesPage,
})
