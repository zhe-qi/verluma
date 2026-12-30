import { requireRoutePermission } from '@/app/routing/route-guard'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/ai-agent')({
  beforeLoad: requireRoutePermission('ai:use'),
})
