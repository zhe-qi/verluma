import { approvalDefinitionIdSchema, approvalEditorPage } from '@/features/approvals/tab-routes'
import { requireRoutePermission } from '@/lib/route-guard'
import { createFileRoute, notFound } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/approval-flow_/$id/edit')({
  staticData: {
    standalonePage: approvalEditorPage,
  },
  beforeLoad: ({ params }) => {
    requireRoutePermission('approval:design')()
    if (!approvalDefinitionIdSchema.safeParse(params.id).success) {
      throw notFound()
    }
  },
})
