import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

export const routeLoaders = {
  '/_authenticated/system/exports': () =>
    import('@/features/system/exports').then((mod) => ({ default: mod.ExportsPage })),
} as const satisfies OptionalRouteLoaders
