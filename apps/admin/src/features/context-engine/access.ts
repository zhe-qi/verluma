import { requireRoutePermission } from '@/app/routing/route-guard'
import { evaluateUserPermission } from '@/components/can'
import { useAuthStore } from '@/stores/auth-store'
import { redirect } from '@tanstack/react-router'

export const contextEnginePermissions = ['context:read', 'context:write'] as const
export const contextEngineSectionPermissions = {
  library: 'context:write',
  search: 'context:read',
  assessment: 'context:read',
  compare: contextEnginePermissions,
  evaluation: 'context:read',
} as const
export type ContextEngineSection = keyof typeof contextEngineSectionPermissions

export function requireContextLibraryAccess() {
  const user = useAuthStore.getState().auth.user
  if (evaluateUserPermission(user, contextEngineSectionPermissions.library)) {
    return
  }
  // 兼容只读用户保存的旧入口。
  requireRoutePermission(contextEngineSectionPermissions.search)()
  throw redirect({ to: '/context-engine/search', replace: true })
}
