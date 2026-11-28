import { SessionsPage } from '@/features/system/sessions'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchSessionsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/sessions')({
  beforeLoad: requireRoutePermission('session:read'),
  loader: ({ context }) => {
    void prefetchSessionsPage(context.queryClient)
  },
  component: SessionsPage,
})
