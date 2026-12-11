import { approvalExamplePage } from '@/features/approvals/tab-routes'
import { requireRoutePermission } from '@/lib/route-guard'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/approval-flow_/example')({
  staticData: {
    standalonePage: approvalExamplePage,
  },
  beforeLoad: requireRoutePermission('approval:design'),
})
