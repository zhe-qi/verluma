import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'

import type { Outcome, Step, StepKind, approvalAssignmentIssue } from './workflow'
import {
  findReviewer,
  findRole,
  type DemoDepartment,
  type DemoRole,
  type ReviewerId,
} from './workflow-directory'

export const kindLabels: Record<StepKind, () => string> = {
  start: m.approval_flow_start,
  approval: m.approval_flow_approval,
  condition: m.approval_flow_condition,
  end: m.approval_flow_end,
}

const roleLabels: Record<DemoRole, () => string> = {
  manager: m.approval_flow_manager,
  finance: m.approval_flow_finance,
  procurement: m.approval_flow_procurement,
  executive: m.approval_flow_role_executive,
  hr: m.approval_flow_role_hr,
  budget: m.approval_flow_role_budget,
  treasury: m.approval_flow_role_treasury,
  warehouse: m.approval_flow_role_warehouse,
  quality: m.approval_flow_role_quality,
  it: m.approval_flow_role_it,
  security: m.approval_flow_role_security,
  data: m.approval_flow_role_data,
  legal: m.approval_flow_role_legal,
  compliance: m.approval_flow_role_compliance,
  audit: m.approval_flow_role_audit,
  operations: m.approval_flow_role_operations,
  regional: m.approval_flow_role_regional,
  project: m.approval_flow_role_project,
}

export const departmentLabels: Record<DemoDepartment, () => string> = {
  administration: m.approval_flow_department_admin,
  finance: m.approval_flow_department_finance,
  procurement: m.approval_flow_department_procurement,
  technology: m.approval_flow_department_technology,
  governance: m.approval_flow_department_governance,
  operations: m.approval_flow_department_operations,
}

export const assignmentIssueLabels: Record<
  NonNullable<ReturnType<typeof approvalAssignmentIssue>>,
  () => string
> = {
  unknownRole: m.approval_flow_unknown_role,
  unknownReviewer: m.approval_flow_unknown_reviewer,
  notEnoughReviewers: m.approval_flow_not_enough_reviewers,
  invalidOrganizationLeader: m.approvals_workflow_leader_invalid,
}

export function roleLabel(id: string) {
  const role = findRole(id)
  return role ? roleLabels[role.id]() : id
}

export const resultLabels = {
  approved: m.approval_flow_approved,
  rejected: m.approval_flow_rejected,
}

export const outcomeLabels: Record<Outcome, () => string> = {
  next: m.approval_flow_continue,
  approve: m.approval_flow_approve,
  reject: m.approval_flow_reject,
  atLeast: m.approval_flow_at_least,
  below: m.approval_flow_below,
}

export function reviewerLabel(id: ReviewerId) {
  const reviewer = findReviewer(id)
  if (!reviewer) {
    return id
  }
  return id.startsWith('demo-')
    ? m.approval_flow_demo_member({ number: id.slice('demo-'.length) })
    : m.approval_flow_reviewer({ id: id.toUpperCase() })
}

export function formatAmount(amount: number) {
  return new Intl.NumberFormat(getLocale(), {
    style: 'currency',
    currency: 'CNY',
    maximumFractionDigits: 0,
  }).format(amount)
}

export function stepTitle({ title, config }: Step, live = false) {
  if (title) {
    return title
  }
  if (live && config.kind !== 'end') {
    return kindLabels[config.kind]()
  }
  switch (config.kind) {
    case 'start':
      return m.approval_flow_submit_request()
    case 'approval':
      return m.approval_flow_role_review({ role: roleLabel(config.role) })
    case 'condition':
      return m.approval_flow_amount_check()
    case 'end':
      return resultLabels[config.result]()
  }
}

export function branchLabel(step: Step, outcome: Outcome, live = false) {
  if (step.config.kind === 'condition') {
    const amount = live ? String(step.config.threshold) : formatAmount(step.config.threshold)
    return outcome === 'atLeast' ? `≥ ${amount}` : `< ${amount}`
  }
  return outcomeLabels[outcome]()
}
