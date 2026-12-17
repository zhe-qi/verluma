import { validateListSearch } from '@/lib/list-search'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchAuditLogsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/audit-logs')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('audit:read'),
  loader: ({ context, location }) => {
    void prefetchAuditLogsPage(context.queryClient, location.search)
  },
})
