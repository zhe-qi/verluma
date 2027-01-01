import { requireRoutePermission } from '@/app/routing/route-guard'
import { contextEngineSectionPermissions } from '@/features/context-engine/access'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/context-engine_/evaluation')({
  staticData: { activeOnly: true },
  beforeLoad: requireRoutePermission(contextEngineSectionPermissions.evaluation, 'all'),
})
