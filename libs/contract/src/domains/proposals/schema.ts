import { z } from 'zod'

import { IsoDateTimeSchema, UuidSchema } from '#core/primitives'
import { ExportJobStatusSchema, RecordStatusSchema } from '#enums'

import { CreateDictItemInputSchema, DictTypeSchema } from '../dicts/schema.ts'
import { NoticeSchema, NoticeVersionSchema } from '../notices/schema.ts'

const draftText = z.strictObject({
  title: NoticeSchema.shape.title,
  content: NoticeSchema.shape.content,
})

export const ProposedNoticeSchema = draftText.partial().extend({
  kind: z.literal('notice'),
  id: UuidSchema,
})

export const ProposedItemSchema = z.strictObject({
  kind: z.literal('item'),
  code: DictTypeSchema.shape.code,
  ...CreateDictItemInputSchema.pick({ label: true, value: true }).shape,
})
export const ProposedChangeSchema = z.discriminatedUnion('kind', [
  ProposedItemSchema,
  ProposedNoticeSchema.refine(
    (change) => change.title !== undefined || change.content !== undefined,
    {
      message: '至少修改公告草稿的标题或正文',
    },
  ),
  z.strictObject({ kind: z.literal('disable'), ids: z.array(UuidSchema).min(2).max(100) }),
  z.strictObject({
    kind: z.literal('export'),
    status: RecordStatusSchema,
    keyword: z.string().trim().max(100),
  }),
])
export type ProposedChange = z.infer<typeof ProposedChangeSchema>
export const DisableDiffSchema = z.strictObject({
  kind: z.literal('disable'),
  targets: z.array(
    z.strictObject({
      id: UuidSchema,
      username: z.string(),
      departmentId: UuidSchema.nullable(),
      updatedAt: IsoDateTimeSchema,
      authorityVersion: z.string(),
    }),
  ),
})
export const ProposalDiffSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('notice'),
    id: UuidSchema,
    targetVersion: NoticeVersionSchema,
    approvalRequired: z.boolean(),
    before: draftText,
    after: draftText,
  }),
  z.strictObject({
    kind: z.literal('item'),
    parent: DictTypeSchema.pick({
      id: true,
      name: true,
      code: true,
      updatedAt: true,
      isPublic: true,
    }),
    label: z.string(),
    value: z.string(),
  }),
  DisableDiffSchema,
  z.strictObject({
    kind: z.literal('export'),
    status: RecordStatusSchema,
    keyword: z.string(),
    rows: z.array(
      z.strictObject({
        id: UuidSchema,
        code: z.string(),
        name: z.string(),
        status: RecordStatusSchema,
        sortOrder: z.int(),
        createdAt: IsoDateTimeSchema,
      }),
    ),
  }),
])
export type ProposalDiff = z.infer<typeof ProposalDiffSchema>
export const ProposalActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('submit'), reviewerId: UuidSchema }),
  z.strictObject({ action: z.enum(['confirm', 'approve', 'reject', 'cancel']) }),
])
export const ProposalDecisionSchema = z.strictObject({
  id: UuidSchema,
  version: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: ProposalActionSchema,
})
export type ProposalDecision = z.infer<typeof ProposalDecisionSchema>
export const ProposalResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('notice'), id: UuidSchema, updatedAt: IsoDateTimeSchema }),
  z.strictObject({ kind: z.literal('item'), id: UuidSchema, value: z.string() }),
  z.strictObject({ kind: z.literal('disable'), ids: z.array(UuidSchema) }),
  z.strictObject({ kind: z.literal('export'), id: UuidSchema }),
])
export type ProposalResult = z.infer<typeof ProposalResultSchema>
export const ProposalCardSchema = z.strictObject({
  id: UuidSchema,
  actorId: UuidSchema,
  source: z.enum(['embedded', 'external']),
  client: z.string(),
  version: z.int(),
  digest: z.string(),
  expiresAt: IsoDateTimeSchema,
  reviewerId: UuidSchema.nullable(),
  decidedBy: UuidSchema.nullable(),
  decidedAt: IsoDateTimeSchema.nullable(),
  state: z.enum([
    'pending',
    'review',
    'confirmed',
    'approved',
    'cancelled',
    'rejected',
    'expired',
    'invalid',
  ]),
  diff: ProposalDiffSchema,
  result: ProposalResultSchema.nullable(),
  jobStatus: ExportJobStatusSchema.nullable(),
})
export type ProposalCard = z.infer<typeof ProposalCardSchema>
export const ProposalLookupSchema = z.strictObject({ id: UuidSchema })
export const ProposalPageSchema = z.strictObject({ before: UuidSchema.optional() })
export const ProposalListSchema = z.array(
  z.object({
    id: UuidSchema,
    assigned: z.boolean(),
    createdAt: IsoDateTimeSchema,
    closed: z.boolean(),
  }),
)
