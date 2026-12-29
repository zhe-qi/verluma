import type { NavLink } from '@/components/layout/types'
import { invalidateApprovalInstances } from '@/features/approvals/queries'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import type { QueryClient } from '@tanstack/react-query'
import { ClipboardCheck, GitBranch } from 'lucide-react'

export { ApprovalFlowRouteFallback as ApprovalEditorRouteFallback } from '@/features/_approval-flow/approval-flow-layout'
export { ApprovalNotificationPanel } from '@/features/approvals/notification-panel'
export {
  subscribeApprovalEvents,
  useApprovalCounts,
  submitBusinessApproval,
} from '@/features/approvals/queries'

export { getApprovalTabRoute } from '@/features/approvals/tab-routes'

export const approvalsInstalled: boolean = true
export const approvalNotificationTabLabel = m.approvals_notification_tab

export function refreshApprovalEvents(client: QueryClient) {
  invalidateApprovalInstances(client)
  void client.invalidateQueries({ queryKey: orpc.approvals.listNotifications.key() })
}

export const approvalPermissionMessages = {
  'approval:design': [m.approvals_permission_group, m.approvals_permission_design],
  'approval:read': [m.approvals_permission_group, m.approvals_permission_read],
  'approval:start': [m.approvals_permission_group, m.approvals_permission_start],
  'approval:vote': [m.approvals_permission_group, m.approvals_permission_vote],
  'approval:retry': [m.approvals_permission_group, m.approvals_permission_retry],
} as const

export function approvalNavItems(): NavLink[] {
  return [
    {
      title: m.approvals_center(),
      url: '/approvals',
      icon: ClipboardCheck,
      permission: 'approval:read',
    },
    {
      title: m.approvals_definitions(),
      url: '/approval-flow',
      icon: GitBranch,
      permission: 'approval:design',
    },
  ]
}
