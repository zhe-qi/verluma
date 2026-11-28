import { ExportsPage } from '@/features/system/exports'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchExportsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/exports')({
  beforeLoad: requireRoutePermission('export:read'),
  loader: ({ context }) => {
    void prefetchExportsPage(context.queryClient)
  },
  component: ExportsPage,
})
