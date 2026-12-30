import { requireRoutePermission } from '@/app/routing/route-guard'
import { approvalDefinitionIdSchema, approvalEditorPage } from '@/features/approvals/tab-routes'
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
