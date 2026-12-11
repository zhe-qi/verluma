import { m } from '@/paraglide/messages.js'
import { FlaskConical, Pencil } from 'lucide-react'
import { z } from 'zod'

export const approvalDefinitionIdSchema = z.uuid()

export const approvalEditorPage = {
  parentPath: '/approval-flow',
  title: m.approvals_edit_workflow,
  icon: Pencil,
}
export const approvalExamplePage = {
  parentPath: '/approval-flow',
  title: m.approvals_workflow_example,
  icon: FlaskConical,
}

export function getApprovalTabRoute(pathname: string) {
  if (pathname === '/approval-flow/example') {
    return { ...approvalExamplePage, routeId: '/_authenticated/approval-flow_/example' }
  }
  const id = /^\/approval-flow\/([^/]+)\/edit$/.exec(pathname)?.[1]
  if (id && approvalDefinitionIdSchema.safeParse(id).success) {
    return { ...approvalEditorPage, routeId: '/_authenticated/approval-flow_/$id/edit' }
  }
}
