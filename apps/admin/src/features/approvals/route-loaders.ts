import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

export const routeLoaders = {
  '/_authenticated/approval-flow': () =>
    import('./definitions').then((mod) => ({ default: mod.ApprovalDefinitionsPage })),
  '/_authenticated/approval-flow_/$id/edit': () =>
    import('./designer').then((mod) => ({ default: mod.ApprovalDesigner })),
  '/_authenticated/approval-flow_/example': () =>
    import('./designer').then((mod) => ({ default: mod.ApprovalExamplePage })),
  '/_authenticated/approvals': () =>
    import('./center').then((mod) => ({ default: mod.ApprovalCenterPage })),
} satisfies OptionalRouteLoaders
