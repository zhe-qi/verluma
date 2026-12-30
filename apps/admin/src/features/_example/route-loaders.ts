import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

export const routeLoaders = {
  '/_authenticated/example': () =>
    import('@/features/_example').then((mod) => ({ default: mod.ExampleCrudPage })),
} as const satisfies OptionalRouteLoaders
