import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

export const routeLoaders = {
  '/_authenticated/system/ops-monitor': () =>
    import('@/features/system/ops-monitor').then((mod) => ({ default: mod.OpsMonitorPage })),
  '/_authenticated/system/webhooks': () =>
    import('@/features/system/webhooks').then((mod) => ({ default: mod.WebhooksPage })),
} as const satisfies OptionalRouteLoaders
