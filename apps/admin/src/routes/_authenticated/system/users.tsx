import { UsersPage } from '@/features/system/users'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchUsersPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/users')({
  beforeLoad: requireRoutePermission('user:read'),
  loader: ({ context }) => {
    void prefetchUsersPage(context.queryClient)
  },
  component: UsersPage,
})
