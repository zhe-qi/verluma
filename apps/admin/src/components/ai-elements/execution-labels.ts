import type { StatusTone } from '@/components/status-badge'
import { m } from '@/paraglide/messages.js'

import type {
  AiApprovalStatusSchema,
  AiToolExecutionStatusSchema,
  AiToolRiskTierSchema,
} from '@verluma/contract'

export const approvalLabels: Record<
  (typeof AiApprovalStatusSchema)['options'][number],
  () => string
> = {
  not_required: m.ai_approval_not_required,
  pending: m.ai_approval_pending,
  approved: m.ai_approval_approved,
  rejected: m.ai_approval_rejected,
  expired: m.ai_approval_expired,
}

export const executionLabels: Record<
  (typeof AiToolExecutionStatusSchema)['options'][number],
  () => string
> = {
  pending: m.ai_tool_pending,
  running: m.ai_execution_running,
  succeeded: m.ai_execution_succeeded,
  failed: m.ai_execution_failed,
  cancelled: m.ai_tool_cancelled,
}

export const riskLabels: Record<(typeof AiToolRiskTierSchema)['options'][number], () => string> = {
  read: m.ai_risk_read,
  preference: m.ai_risk_preference,
  client: m.ai_risk_client,
  write: m.ai_risk_write,
}

export const approvalTones: Record<keyof typeof approvalLabels, StatusTone> = {
  not_required: 'neutral',
  pending: 'info',
  approved: 'success',
  rejected: 'danger',
  expired: 'warning',
}

export const executionTones: Record<keyof typeof executionLabels, StatusTone> = {
  pending: 'neutral',
  running: 'info',
  succeeded: 'success',
  failed: 'danger',
  cancelled: 'neutral',
}
