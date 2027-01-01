import { requireRoutePermission } from '@/app/routing/route-guard'
import { comparePage } from '@/features/context-engine/tab-routes'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/context-engine_/compare')({
  staticData: { activeOnly: true, standalonePage: comparePage },
  beforeLoad: requireRoutePermission(comparePage.permission, 'all'),
})
