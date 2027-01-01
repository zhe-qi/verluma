import { requireRoutePermission } from '@/app/routing/route-guard'
import { contextEngineSectionPermissions } from '@/features/context-engine/access'
import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/context-engine_/history')({
  beforeLoad: () => {
    requireRoutePermission(contextEngineSectionPermissions.search)()
    throw redirect({ to: '/context-engine/search', hash: 'history', replace: true })
  },
})
