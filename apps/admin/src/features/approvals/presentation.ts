import type { StatusTone } from '@/components/status-badge'
import { type orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'

import type { ApprovalNotification } from '@verluma/contract'

export type ApprovalDetails = Awaited<ReturnType<typeof orpcClient.approvals.detail>>
export type ApprovalSummary = Awaited<ReturnType<typeof orpcClient.approvals.list>>['items'][number]
export type DefinitionSummary = Awaited<
  ReturnType<typeof orpcClient.approvals.listDefinitions>
>['items'][number]

export function approvalBusinessLabel(businessType: string) {
  switch (businessType) {
    case 'notice.publish':
      return m.approvals_business_notice_publish()
    case 'export.users.full':
      return m.approvals_business_full_user_export()
    default:
      return businessType
  }
}

export const statusLabels: Record<ApprovalSummary['status'], () => string> = {
  pending: m.approvals_status_pending,
  approved: m.approvals_status_approved,
  rejected: m.approvals_status_rejected,
  withdrawn: m.approvals_status_withdrawn,
  expired: m.approvals_status_expired,
}

export const statusTones: Record<ApprovalSummary['status'], StatusTone> = {
  pending: 'info',
  approved: 'success',
  rejected: 'danger',
  withdrawn: 'neutral',
  expired: 'warning',
}

export const executionTones: Record<ApprovalSummary['executionStatus'], StatusTone> = {
  none: 'neutral',
  pending: 'info',
  succeeded: 'success',
  failed: 'danger',
}

export const executionLabels: Record<ApprovalSummary['executionStatus'], () => string> = {
  none: m.approvals_execution_none,
  pending: m.approvals_execution_pending,
  succeeded: m.approvals_execution_succeeded,
  failed: m.approvals_execution_failed,
}

export const nodeStatusLabels: Record<ApprovalDetails['nodes'][number]['status'], () => string> = {
  active: m.approvals_node_active,
  approved: m.approvals_status_approved,
  rejected: m.approvals_status_rejected,
  withdrawn: m.approvals_status_withdrawn,
  expired: m.approvals_status_expired,
}

export const eventLabels: Record<ApprovalDetails['events'][number]['kind'], () => string> = {
  started: m.approvals_event_started,
  assigned: m.approvals_event_assigned,
  assignmentFailed: m.approvals_event_assignmentFailed,
  voted: m.approvals_event_voted,
  reminded: m.approvals_event_reminded,
  approved: m.approvals_status_approved,
  rejected: m.approvals_status_rejected,
  withdrawn: m.approvals_status_withdrawn,
  expired: m.approvals_status_expired,
  executionSucceeded: m.approvals_event_executionSucceeded,
  executionFailed: m.approvals_event_executionFailed,
}

const notificationTitles: Partial<
  Record<ApprovalNotification['kind'], readonly [string, () => string]>
> = {
  assigned: ['收到审批待办', m.approvals_notification_assigned],
  reminded: ['审批待办提醒', m.approvals_notification_reminded],
  approved: ['审批已通过', eventLabels.approved],
  rejected: ['审批已驳回', eventLabels.rejected],
  withdrawn: ['审批已撤回', eventLabels.withdrawn],
  expired: ['审批已超时', eventLabels.expired],
  executionFailed: ['审批结果执行失败', eventLabels.executionFailed],
}

export function displayApprovalNotification({ kind, title, content }: ApprovalNotification) {
  if (getLocale() !== 'en') {
    return { title, content }
  }
  const translation = notificationTitles[kind]
  return {
    title: translation && title === translation[0] ? translation[1]() : title,
    content:
      content === '打开审批中心查看详情。' ? m.approvals_notification_open_detail() : content,
  }
}
