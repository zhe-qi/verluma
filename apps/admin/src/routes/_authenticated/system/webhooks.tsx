import { WebhooksPage } from '@/features/system/webhooks'
import { requireRoutePermission } from '@/lib/route-guard'
import { prefetchWebhooksPage } from '@/lib/route-prefetch'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/webhooks')({
  beforeLoad: requireRoutePermission('ops:read'),
  loader: ({ context }) => {
    void prefetchWebhooksPage(context.queryClient)
  },
  component: WebhooksPage,
})
