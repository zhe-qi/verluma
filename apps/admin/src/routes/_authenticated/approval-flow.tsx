import { requireRoutePermission } from '@/lib/route-guard'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'

export const Route = createFileRoute('/_authenticated/approval-flow')({
  validateSearch: z.object({
    id: z.uuid().optional().catch(undefined),
    mode: z.enum(['new', 'example']).optional().catch(undefined),
  }),
  beforeLoad: ({ search }) => {
    requireRoutePermission('approval:design')()
    if (search.id) {
      throw redirect({ to: '/approval-flow/$id/edit', params: { id: search.id }, replace: true })
    }
    if (search.mode === 'example') {
      throw redirect({ to: '/approval-flow/example', replace: true })
    }
  },
})
