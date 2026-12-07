import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/departments')({
  beforeLoad: requireRoutePermission('department:read'),
  loader: ({ context }) => {
    void prefetchDepartmentsPage(context.queryClient)
  },
})

function prefetchDepartmentsPage(queryClient: QueryClient) {
  return queryClient.query(orpc.departments.listLevel.queryOptions({ input: {} })).then(noop, noop)
}
