import { DepartmentsPage } from '@/features/system/departments'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchDepartmentsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/departments')({
  beforeLoad: requireRoutePermission('department:read'),
  loader: ({ context }) => {
    void prefetchDepartmentsPage(context.queryClient)
  },
  component: DepartmentsPage,
})
