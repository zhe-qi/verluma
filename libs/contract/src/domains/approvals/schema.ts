import { z } from 'zod'

import {
  createCursorPageSchema,
  createCursorQuerySchema,
  createOffsetPageSchema,
  createOffsetQuerySchema,
} from '#core/pagination'
import { IsoDateTimeSchema, UuidSchema } from '#core/primitives'

const stepId = z.string().trim().min(1).max(100)
const key = z.string().regex(/^[a-z][a-z0-9._-]{0,99}$/)
const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,99}$/)
const title = z.string().trim().min(1).max(120)
const decision = z.enum(['approve', 'reject'])
export const ApprovalConfigSchema = z.object({
  kind: z.literal('approval'),
  role: z.string().max(100).toLowerCase(),
  assignment: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('people'), ids: z.array(UuidSchema).min(1).max(250) }),
    z.object({ kind: z.literal('role') }),
    z.object({ kind: z.literal('organizationLeader') }),
  ]),
  quorum: z.int().min(1).max(250),
  timeoutMinutes: z.int().min(1).max(43200).optional(),
})
export const ApprovalGraphSchema = z.object({
  version: z.literal(3),
  steps: z
    .array(
      z.object({
        id: stepId,
        title: z.string().trim().max(60),
        position: z.object({ x: z.number(), y: z.number() }),
        config: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('start') }),
          ApprovalConfigSchema,
          z.object({
            kind: z.literal('condition'),
            field: fieldName.optional(),
            threshold: z.number(),
          }),
          z.object({ kind: z.literal('end'), result: z.enum(['approved', 'rejected']) }),
        ]),
      }),
    )
    .min(1)
    .max(30),
  transitions: z
    .array(
      z.object({
        source: stepId,
        target: stepId,
        outcome: z.enum(['next', 'approve', 'reject', 'atLeast', 'below']),
      }),
    )
    .max(60),
})
export type ApprovalGraph = z.infer<typeof ApprovalGraphSchema>
export type ApprovalConfig = z.infer<typeof ApprovalConfigSchema>
export const ApprovalFieldsSchema = z
  .record(fieldName, z.number())
  .refine((fields) => Object.keys(fields).length <= 30)
export const ApprovalIdSchema = z.object({ id: UuidSchema })
export const ApprovalPageInputSchema = createCursorQuerySchema(['createdAt']).pick({
  cursor: true,
  limit: true,
  keyword: true,
})
export const ApprovalTableInputSchema = createOffsetQuerySchema(['createdAt']).pick({
  page: true,
  pageSize: true,
  keyword: true,
})
export const ApprovalDefinitionSummarySchema = z.object({
  id: UuidSchema,
  key,
  name: title,
  businessType: key,
  revision: z.int32().positive(),
  publishedVersion: z.int32().positive().nullable(),
  isActive: z.boolean(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
})
export const ApprovalDefinitionSchema = ApprovalDefinitionSummarySchema.extend({
  graph: ApprovalGraphSchema,
})
export const ApprovalDefinitionPageSchema = createOffsetPageSchema(ApprovalDefinitionSummarySchema)
export const PublishedApprovalDefinitionPageSchema = createCursorPageSchema(
  ApprovalDefinitionSummarySchema,
)
export const SaveApprovalDraftSchema = ApprovalDefinitionSchema.pick({
  key: true,
  name: true,
  businessType: true,
  graph: true,
}).extend({ id: UuidSchema.optional(), expectedRevision: z.int32().nonnegative() })
const ApprovalDefinitionRevisionSchema = ApprovalIdSchema.extend({
  expectedRevision: z.int32().positive(),
})
export const PublishApprovalSchema = ApprovalDefinitionRevisionSchema
export const DeleteApprovalDraftSchema = ApprovalDefinitionRevisionSchema
export const SetApprovalActiveSchema = ApprovalDefinitionRevisionSchema.extend({
  active: z.boolean(),
})
export const ApprovalVersionSchema = z.object({
  id: UuidSchema,
  definitionId: UuidSchema,
  version: z.int32().positive(),
  graph: ApprovalGraphSchema,
  createdAt: IsoDateTimeSchema,
})
export const ListApprovalVersionsSchema = ApprovalPageInputSchema.omit({ keyword: true }).extend(
  ApprovalIdSchema.shape,
)
export const ApprovalVersionPageSchema = createCursorPageSchema(ApprovalVersionSchema)
export const SimulateApprovalSchema = z.object({
  graph: ApprovalGraphSchema,
  businessType: key,
  fields: ApprovalFieldsSchema,
  decisions: z.record(stepId, decision),
})
export const ApprovalSimulationSchema = z.object({
  path: z.array(stepId),
  result: z.enum(['approved', 'rejected', 'waiting']),
})
export const StartApprovalSchema = z.object({
  definitionId: UuidSchema,
  businessId: z.string().trim().min(1).max(200),
  resubmissionOf: UuidSchema.optional(),
})
export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'withdrawn',
  'expired',
])
export const ApprovalExecutionStatusSchema = z.enum(['none', 'pending', 'succeeded', 'failed'])
export const ApprovalNodeStatusSchema = z.enum([
  'active',
  'approved',
  'rejected',
  'withdrawn',
  'expired',
])
export const ApprovalEventKindSchema = z.enum([
  'started',
  'assigned',
  'assignmentFailed',
  'voted',
  'reminded',
  'approved',
  'rejected',
  'withdrawn',
  'expired',
  'executionSucceeded',
  'executionFailed',
])
export const ApprovalInstanceSummarySchema = z.object({
  id: UuidSchema,
  definitionId: UuidSchema,
  version: z.int32().positive(),
  definitionName: title,
  businessType: key,
  businessId: z.string(),
  businessVersion: z.string(),
  summary: z.string(),
  applicantId: UuidSchema,
  status: ApprovalStatusSchema,
  executionStatus: ApprovalExecutionStatusSchema,
  executionError: z.string().nullable(),
  resubmissionOf: UuidSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
})
export const ListApprovalInstancesSchema = ApprovalTableInputSchema.extend({
  status: ApprovalStatusSchema.optional(),
  view: z.enum(['pending', 'started', 'handled']).optional(),
})
export const ApprovalInstancePageSchema = createOffsetPageSchema(ApprovalInstanceSummarySchema)
export const ApprovalNodeSchema = z.object({
  id: UuidSchema,
  stepId,
  title: z.string(),
  quorum: z.int().positive(),
  status: ApprovalNodeStatusSchema,
  deadlineAt: IsoDateTimeSchema,
  createdAt: IsoDateTimeSchema,
  assignees: z.array(UuidSchema),
  votes: z.array(
    z.object({
      userId: UuidSchema,
      decision,
      reason: z.string().nullable(),
      createdAt: IsoDateTimeSchema,
    }),
  ),
})
export const ApprovalEventSchema = z.object({
  id: UuidSchema,
  kind: ApprovalEventKindSchema,
  actorId: UuidSchema.nullable(),
  nodeId: UuidSchema.nullable(),
  createdAt: IsoDateTimeSchema,
})
export const ApprovalDetailSchema = ApprovalInstanceSummarySchema.extend({
  graph: ApprovalGraphSchema,
  currentNodeId: UuidSchema.nullable(),
  nodes: z.array(ApprovalNodeSchema),
  events: z.array(ApprovalEventSchema),
  canVote: z.boolean(),
  canWithdraw: z.boolean(),
  resubmitDefinitionId: UuidSchema.nullable(),
  canRemind: z.boolean(),
  canRetry: z.boolean(),
})
export const ApprovalNodeIdSchema = ApprovalIdSchema.extend({ nodeId: UuidSchema })
export const ApprovalVoteSchema = ApprovalNodeIdSchema.extend({
  decision,
  reason: z.string().trim().min(1).max(1000).optional(),
}).refine((input) => input.decision === 'approve' || Boolean(input.reason), {
  message: '驳回必须填写理由',
  path: ['reason'],
})
export const ApprovalNotificationsInputSchema = ApprovalPageInputSchema.omit({
  keyword: true,
}).extend({ unreadOnly: z.boolean().optional() })
export const ApprovalNotificationSchema = z.object({
  id: UuidSchema,
  instanceId: UuidSchema,
  kind: ApprovalEventKindSchema,
  title: z.string(),
  content: z.string(),
  readAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
})
export const ApprovalNotificationsPageSchema = createCursorPageSchema(ApprovalNotificationSchema)
export const ApprovalCountsSchema = z.object({
  unread: z.int().nonnegative(),
  pending: z.int().nonnegative(),
})
export type ApprovalInstanceStatus = z.infer<typeof ApprovalStatusSchema>
export type ApprovalNodeStatus = z.infer<typeof ApprovalNodeStatusSchema>
export type ApprovalExecutionStatus = z.infer<typeof ApprovalExecutionStatusSchema>
export type ApprovalEventKind = z.infer<typeof ApprovalEventKindSchema>
export type ApprovalDefinition = z.infer<typeof ApprovalDefinitionSchema>
export type ApprovalVersion = z.infer<typeof ApprovalVersionSchema>
export type ApprovalInstanceSummary = z.infer<typeof ApprovalInstanceSummarySchema>
export type ApprovalDetail = z.infer<typeof ApprovalDetailSchema>
export type ApprovalNotification = z.infer<typeof ApprovalNotificationSchema>
