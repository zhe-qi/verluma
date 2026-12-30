import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

export const routeLoaders = {
  '/_authenticated/system/enterprise-identity': () =>
    import('@/features/system/enterprise-identity').then((mod) => ({
      default: mod.EnterpriseIdentityPage,
    })),
} as const satisfies OptionalRouteLoaders
