import { requireRoutePermission } from '@/app/routing/route-guard'
import { assessmentPage } from '@/features/context-engine/tab-routes'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/context-engine_/assessment')({
  staticData: { activeOnly: true, standalonePage: assessmentPage },
  beforeLoad: requireRoutePermission(assessmentPage.permission, 'all'),
})
