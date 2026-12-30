import { resolveTaskCenterTab, taskCenterPermissions } from '@/app/modules/exports.gen'
import { requireRoutePermission } from '@/app/routing/route-guard'
import { evaluateUserPermission } from '@/components/can'
import { orpc } from '@/lib/orpc'
import { useAuthStore } from '@/stores/auth-store'
import { noop } from '@tanstack/react-query'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { z } from 'zod'

export const Route = createFileRoute('/_authenticated/system/exports')({
  validateSearch: z.object({
    tab: z.enum(['imports', 'exports']).optional().catch(undefined),
    id: z.uuid().optional().catch(undefined),
  }),
  beforeLoad: () => {
    if (!taskCenterPermissions.length) {
      throw redirect({ to: '/403' })
    }
    return requireRoutePermission(taskCenterPermissions)()
  },
  loaderDeps: ({ search }) => ({ tab: search.tab }),
  loader: ({ context, deps }) =>
    context.prefetch((queryClient) => {
      const user = useAuthStore.getState().auth.user
      const tab = resolveTaskCenterTab(
        deps.tab,
        evaluateUserPermission(user, 'import:read'),
        evaluateUserPermission(user, 'export:read'),
      )
      const input = { page: 1, pageSize: 20 }
      if (tab === 'imports') {
        return queryClient.query(orpc.imports.list.queryOptions({ input })).then(noop, noop)
      }
      return queryClient.query(orpc.exports.list.queryOptions({ input })).then(noop, noop)
    }),
})
