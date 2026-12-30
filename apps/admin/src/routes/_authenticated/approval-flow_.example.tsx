import { requireRoutePermission } from '@/app/routing/route-guard'
import { approvalExamplePage } from '@/features/approvals/tab-routes'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/approval-flow_/example')({
  staticData: {
    standalonePage: approvalExamplePage,
  },
  beforeLoad: requireRoutePermission('approval:design'),
})
