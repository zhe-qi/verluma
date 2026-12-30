import { isInstalledPage } from '@/app/routing/route-chunks'
import { evaluateUserPermission, type AuthzSubject } from '@/components/can'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useTabsStore } from '@/stores/tabs-store'
import { defaultParseSearch, type NavigateFn } from '@tanstack/react-router'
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
  if (
    search?.keyword === '' ||
    (search?.keyword !== undefined && !AI_KEYWORD_SEARCH_PATHNAMES.has(pathname)) ||
    (search?.status !== undefined && !AI_STATUS_SEARCH_PATHNAMES.has(pathname))
  ) {
    return null
  }
  return parsed.data
}

// 路由地址只从本机目标标签取，不能把来源页面的查询条件带到另一业务域。
export function readTabSearch(href?: string) {
  const url = new URL(href ?? '/', 'https://localhost')
  return defaultParseSearch(url.search)
}

export function navigateToAiPage(navigate: NavigateFn, target: Target) {
  if (!isInstalledPage(target.pathname)) {
    return
  }
  const tab = useTabsStore.getState().tabs.find((item) => item.key === target.pathname)
  return navigate({
    to: target.pathname,
    state: { aiHomeVisitId: useAiAssistantStore.getState().homeVisitId },
    search: () => target.search ?? readTabSearch(tab?.href),
  })
}
