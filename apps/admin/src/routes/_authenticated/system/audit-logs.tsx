import { requireRoutePermission } from '@/app/routing/route-guard'
import { prefetchAuditLogsPage } from '@/app/routing/route-prefetch'
import { validateListSearch } from '@/lib/list-search'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/audit-logs')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('audit:read'),
  loader: ({ context }) => context.prefetch(prefetchAuditLogsPage),
})
