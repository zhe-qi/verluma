import { Context, Effect } from 'effect'
import { z } from 'zod'

import { defineTaskDescriptor } from '#infra/hatchet.layer'
import type { ApprovalBusinessRegistration } from '#shared/approval-bindings'
import type { AppError } from '#shared/errors'
import type { ApprovalEventKind } from '@verluma/contract'
import { UuidSchema } from '@verluma/contract'

const instanceInput = z.object({ instanceId: UuidSchema, outboxEventId: UuidSchema.optional() })
export const runTask = defineTaskDescriptor(
  'approvals.run',
  instanceInput.extend({ nodeId: UuidSchema.optional() }),
)
export const signalTask = defineTaskDescriptor(
  'approvals.signal',
  instanceInput.extend({ nodeId: UuidSchema }),
)
export const executeTask = defineTaskDescriptor(
  'approvals.execute',
  instanceInput.extend({ priorFailures: z.int().nonnegative().optional() }),
)
export const APPROVAL_CHANGED = 'approvals.changed'

export type ApprovalBusinessAdapter = Effect.Success<ApprovalBusinessRegistration['make']>
export const ApprovalBusinessAdapters = Context.Reference<
  Readonly<Record<string, ApprovalBusinessAdapter>>
>('@verluma/api/ApprovalBusinessAdapters', { defaultValue: () => ({}) })
export interface ApprovalOrganizationPort {
  readonly leaders: (applicantId: string) => Effect.Effect<readonly string[], AppError>
  readonly available?: boolean
}
export const ApprovalOrganization = Context.Reference<ApprovalOrganizationPort>(
  '@verluma/api/ApprovalOrganization',
  { defaultValue: () => ({ available: false, leaders: () => Effect.succeed([]) }) },
)
export interface ApprovalNotificationEvent {
  eventId: string
  kind: ApprovalEventKind
  instanceId: string
  nodeId: string | null
  recipients: readonly string[]
  summary: string
}
export const ApprovalNotifications = Context.Reference<{
  record: (event: ApprovalNotificationEvent) => Effect.Effect<void, AppError>
}>('@verluma/api/ApprovalNotifications', { defaultValue: () => ({ record: () => Effect.void }) })
