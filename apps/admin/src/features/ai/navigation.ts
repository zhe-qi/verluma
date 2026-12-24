import { evaluateUserPermission, type AuthzSubject } from '@/components/can'
import { isInstalledPage } from '@/lib/route-chunks'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { type NavigateFn } from '@tanstack/react-router'
import { z } from 'zod'

import { AiNavigationSchema, isPermission } from '@verluma/contract'

import {
  AI_KEYWORD_SEARCH_PATHNAMES,
  AI_PAGE_PATHNAMES,
  AI_PAGE_PERMISSIONS,
  AI_STATUS_SEARCH_PATHNAMES,
} from './navigation.gen'

export const AdminAiPathnameSchema = z
  .enum(AI_PAGE_PATHNAMES)
  .refine((path): boolean => isInstalledPage(path))
export const AdminAiRouteContextSchema = z.strictObject({ pathname: AdminAiPathnameSchema })
export type AiNavigationPath = z.infer<typeof AdminAiPathnameSchema>

declare module '@tanstack/react-router' {
  interface HistoryState {
    aiActivationId?: string
    aiHomeVisitId?: string
  }
}

const AdminAiNavigationSchema = AdminAiRouteContextSchema.extend({
  search: AiNavigationSchema.shape.search,
})
type Target = z.infer<typeof AdminAiNavigationSchema>

export function resolveAiNavigation(user: AuthzSubject | null, input: unknown): Target | null {
  const parsed = AdminAiNavigationSchema.safeParse(input)
  if (!parsed.success || (parsed.data.search?.view && parsed.data.pathname !== '/system/users')) {
    return null
  }
  const action = AI_PAGE_PERMISSIONS[parsed.data.pathname]
  if (!isPermission(action) || !evaluateUserPermission(user, ['ai:use', action], 'all')) {
    return null
  }
  const { pathname, search } = parsed.data
  return {
    pathname,
    search: search && {
      keyword: AI_KEYWORD_SEARCH_PATHNAMES.has(pathname) ? search.keyword : undefined,
      status: AI_STATUS_SEARCH_PATHNAMES.has(pathname) ? search.status : undefined,
      ...(search.view && { view: search.view }),
    },
  }
}

export function navigateToAiPage(navigate: NavigateFn, target: Target) {
  if (!isInstalledPage(target.pathname)) {
    return
  }
  return navigate({
    to: target.pathname,
    state: { aiHomeVisitId: useAiAssistantStore.getState().homeVisitId },
    search: () => target.search ?? {},
  })
}
