import type { OptionalRouteLoaders } from '@/lib/route-chunks'

export const routeLoaders = {
  '/_authenticated/system/exports': () =>
    import('@/features/system/exports').then((mod) => ({ default: mod.ExportsPage })),
} as const satisfies OptionalRouteLoaders
