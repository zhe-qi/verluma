import type { OptionalRouteLoaders } from '@/lib/route-chunks'

export const routeLoaders = {
  '/_authenticated/audit/ai': () =>
    import('@/features/ai-audit').then((mod) => ({ default: mod.AiAuditPage })),
} as const satisfies OptionalRouteLoaders
