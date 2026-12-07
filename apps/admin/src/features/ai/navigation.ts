import { evaluateUserPermission, type AuthzSubject } from '@/components/can'
import { isInstalledPage } from '@/lib/route-chunks'
import { type NavigateFn } from '@tanstack/react-router'
import { z } from 'zod'

import { AiNavigationSchema, isPermission } from '@verluma/contract'

export const AdminAiPathnameSchema = z
  .enum([
    '/',
    '/system/users',
    '/system/roles',
    '/system/departments',
    '/system/dicts',
    '/system/params',
    '/system/audit-logs',
    '/system/ops-monitor',
    '/system/webhooks',
    '/system/notices',
    '/system/exports',
  ])
  .refine((path): boolean => isInstalledPage(path))
export const AdminAiRouteContextSchema = z.strictObject({ pathname: AdminAiPathnameSchema })
export type AiNavigationPath = z.infer<typeof AdminAiPathnameSchema>

const ADMIN_AI_PAGE_PERMISSIONS = {
  '/': 'ai:use',
  '/system/users': 'user:read',
  '/system/roles': 'role:read',
  '/system/departments': 'department:read',
  '/system/dicts': 'dict:read',
  '/system/params': 'param:read',
  '/system/audit-logs': 'audit:read',
  '/system/ops-monitor': 'ops:read',
  '/system/webhooks': 'ops:read',
  '/system/notices': 'notice:read',
  '/system/exports': 'export:read',
} as const satisfies Record<AiNavigationPath, string>

const AdminAiNavigationSchema = AdminAiRouteContextSchema.extend({
  search: AiNavigationSchema.shape.search,
})
type Target = z.infer<typeof AdminAiNavigationSchema>

const keywordRoutes: ReadonlySet<AiNavigationPath> = new Set([
  '/system/users',
  '/system/roles',
  '/system/departments',
  '/system/dicts',
  '/system/params',
  '/system/audit-logs',
  '/system/webhooks',
  '/system/notices',
])

export function resolveAiNavigation(user: AuthzSubject | null, input: unknown): Target | null {
  const parsed = AdminAiNavigationSchema.safeParse(input)
  if (!parsed.success) {
    return null
  }
  const action = ADMIN_AI_PAGE_PERMISSIONS[parsed.data.pathname]
  if (!isPermission(action) || !evaluateUserPermission(user, ['ai:use', action], 'all')) {
    return null
  }
  const { pathname, search } = parsed.data
  return {
    pathname,
    search: search && {
      keyword: keywordRoutes.has(pathname) ? search.keyword : undefined,
      status: pathname === '/system/users' ? search.status : undefined,
    },
  }
}

export function navigateToAiPage(navigate: NavigateFn, target: Target) {
  if (!isInstalledPage(target.pathname)) {
    return
  }
  return navigate({
    to: target.pathname,
    search: () => target.search ?? {},
  })
}
