import { z } from 'zod'

import {
  type AiClarificationPointerSchema,
  AiFormViewSchema,
  AiPathnameSchema,
  AiRunViewSchema,
  UuidSchema,
  WorkbenchEditSchema,
  WorkbenchViewSchema,
} from '@verluma/contract'

const modelKey = z.string().min(1).max(128)
const context = z.strictObject({
  conversationId: UuidSchema,
  modelId: modelKey,
  egressPolicyId: modelKey,
  pathname: AiPathnameSchema,
})
export const clarificationBinding = AiRunViewSchema.extend({
  ...context.shape,
  // 仅用于事务内确认调用方看到的仍是当前轮。独立问答不会续期或消费旧问题。
  messageCount: z.int().nonnegative().optional(),
})

const cardId = z
  .string()
  .refine((id) => WorkbenchEditSchema.safeParse({ op: 'remove', id }).success)
export const clarificationGoal = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('scope'),
    destination: z.literal('/system/users').optional(),
    status: z.enum(['active', 'disabled']).optional(),
    count: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('form'),
    draftRevision: AiFormViewSchema.shape.draftRevision,
  }),
  z.strictObject({
    type: z.literal('layout'),
    revision: WorkbenchViewSchema.shape.revision,
    ids: z
      .array(cardId)
      .min(2)
      .max(24)
      .refine((ids) => new Set(ids).size === ids.length),
    operation: z.enum(['remove', 'widen', 'narrow', 'moveFirst', 'full']),
  }),
])
export const clarificationState = context.extend({
  type: z.literal('clarification'),
  session: z.string().regex(/^[a-f0-9]{64}$/),
  goal: clarificationGoal,
})

export type ClarificationBinding = z.infer<typeof clarificationBinding>
export type ClarificationGoal = z.infer<typeof clarificationGoal>
export type ClarificationPointer = z.infer<typeof AiClarificationPointerSchema>
export type ClarificationState = z.infer<typeof clarificationState>
