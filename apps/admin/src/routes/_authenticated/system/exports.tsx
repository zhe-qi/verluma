import { evaluateUserPermission } from '@/components/can'
import {
  resolveTaskCenterTab,
  taskCenterPermissions,
  type CenterTabKey,
} from '@/config/exports.gen'
import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { useAuthStore } from '@/stores/auth-store'
import { noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/exports')({
  validateSearch: (search: Record<string, unknown>): { tab?: CenterTabKey } =>
    search.tab === 'imports' || search.tab === 'exports' ? { tab: search.tab } : {},
  beforeLoad: requireRoutePermission(taskCenterPermissions),
  loaderDeps: ({ search }) => ({ tab: search.tab }),
  loader: ({ context, deps }) => {
    const user = useAuthStore.getState().auth.user
    const tab = resolveTaskCenterTab(
      deps.tab,
      evaluateUserPermission(user, 'import:read'),
      evaluateUserPermission(user, 'export:read'),
    )
    const input = { page: 1, pageSize: 20 }
    if (tab === 'imports') {
      void context.queryClient.query(orpc.imports.list.queryOptions({ input })).then(noop, noop)
    } else {
      void context.queryClient.query(orpc.exports.list.queryOptions({ input })).then(noop, noop)
    }
  },
})
