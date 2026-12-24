import type { OptionalRouteLoaders } from '@/lib/route-chunks'

export const routeLoaders = {
  '/_authenticated/ai-agent': () =>
    import('./assistant-drawer').then((mod) => ({ default: mod.AiAssistantHome })),
} as const satisfies OptionalRouteLoaders
