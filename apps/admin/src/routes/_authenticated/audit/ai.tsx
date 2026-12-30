import { requireRoutePermission } from '@/app/routing/route-guard'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { UuidSchema } from '@verluma/contract'

const searchSchema = z.object({
  tab: z.literal('tools').optional().catch(undefined),
  conversationId: UuidSchema.optional().catch(undefined),
  executionId: UuidSchema.optional().catch(undefined),
  auditLogId: UuidSchema.optional().catch(undefined),
})

export const Route = createFileRoute('/_authenticated/audit/ai')({
  beforeLoad: requireRoutePermission('ai:audit:read'),
  validateSearch: searchSchema,
})
