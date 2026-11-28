import { OpsMonitorPage } from '@/features/system/ops-monitor'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchOpsMonitorPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/ops-monitor')({
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context }) => {
    void prefetchOpsMonitorPage(context.queryClient)
  },
  component: OpsMonitorPage,
})
