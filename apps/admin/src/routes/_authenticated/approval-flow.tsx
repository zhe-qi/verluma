import { requireRoutePermission } from '@/app/routing/route-guard'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

export const Route = createFileRoute('/_authenticated/approval-flow')({
  validateSearch: z.object({
    mode: z.literal('new').optional().catch(undefined),
  }),
  beforeLoad: requireRoutePermission('approval:design'),
})
