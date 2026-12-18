import { z } from 'zod'

import { CreateDictTypeInputSchema, DictTypeSchema } from '../dicts/schema.ts'

export const DictDraftSchema = CreateDictTypeInputSchema.pick({ code: true, name: true }).strict()
export const OpenHandoffSchema = z.strictObject({ ref: z.string().regex(/^[\w-]{43}$/) })
export const DictHandoffSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page') }),
  z.strictObject({ kind: z.literal('detail'), dict: DictTypeSchema }),
  z.strictObject({ kind: z.literal('draft'), draft: DictDraftSchema }),
  z.strictObject({ kind: z.literal('occupied') }),
])
