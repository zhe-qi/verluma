import { evaluateUserPermission, type AuthzSubject } from '@/components/can'
import { type NavigateFn } from '@tanstack/react-router'
import { z } from 'zod'

import { AiNavigationSchema, type Permission } from '@verluma/contract'

export const AdminAiPathnameSchema = z.enum([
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
} satisfies Record<AiNavigationPath, Permission>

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
  if (
    !parsed.success ||
    !evaluateUserPermission(
      user,
      ['ai:use', ADMIN_AI_PAGE_PERMISSIONS[parsed.data.pathname]],
      'all',
    )
  ) {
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
  return navigate({
    to: target.pathname,
    search: () => target.search ?? {},
  })
}
