import { DictsPage } from '@/features/system/dicts'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchDictsPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/dicts')({
  beforeLoad: requireRoutePermission('dict:read'),
  loader: ({ context }) => {
    void prefetchDictsPage(context.queryClient)
  },
  component: DictsPage,
})
