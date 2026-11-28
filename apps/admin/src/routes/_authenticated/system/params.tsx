import { ParamsPage } from '@/features/system/params'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchParamsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/params')({
  beforeLoad: requireRoutePermission('param:read'),
  loader: ({ context }) => {
    void prefetchParamsPage(context.queryClient)
  },
  component: ParamsPage,
})
