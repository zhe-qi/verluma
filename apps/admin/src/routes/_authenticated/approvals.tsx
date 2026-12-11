import { requireRoutePermission } from '@/lib/route-guard'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { ApprovalStatusSchema } from '@verluma/contract'

export const Route = createFileRoute('/_authenticated/approvals')({
  validateSearch: z.object({
    status: ApprovalStatusSchema.extract(['pending', 'approved', 'rejected'])
      .optional()
      .catch(undefined),
    id: z.uuid().optional().catch(undefined),
  }),
  beforeLoad: requireRoutePermission(['approval:read', 'approval:start']),
})
