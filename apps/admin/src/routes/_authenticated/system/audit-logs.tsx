import { AuditLogsPage } from '@/features/system/audit-logs'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchAuditLogsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/audit-logs')({
  beforeLoad: requireRoutePermission('audit:read'),
  loader: ({ context }) => {
    void prefetchAuditLogsPage(context.queryClient)
  },
  component: AuditLogsPage,
})
