import { z } from 'zod'

import { NoticeSchema, NoticeVersionSchema } from '../notices/schema.ts'
import { ProposedNoticeSchema } from '../proposals/schema.ts'

export const OpenNoticeHandoffSchema = z.strictObject({ ref: z.string().regex(/^[\w-]{43}$/) })
export const NoticeHandoffSchema = z.strictObject({
  notice: NoticeSchema,
  draft: ProposedNoticeSchema.pick({ title: true, content: true }),
  expectedVersion: NoticeVersionSchema,
})
