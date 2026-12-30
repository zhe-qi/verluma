import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

export const routeLoaders = {
  '/_authenticated/system/departments': () =>
    import('@/features/system/departments').then((mod) => ({ default: mod.DepartmentsPage })),
} as const satisfies OptionalRouteLoaders
