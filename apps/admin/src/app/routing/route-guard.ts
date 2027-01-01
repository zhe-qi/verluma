import { evaluateUserPermission } from '@/components/can'
import { useAuthStore } from '@/stores/auth-store'
import { redirect } from '@tanstack/react-router'

import { type Permission } from '@verluma/contract/permissions'

/**
 * 路由级权限守卫（ADR 0004）：
 * 挂在 `/_authenticated/system/*` 路由的 `beforeLoad`，防止无权用户通过地址栏直达页面后发 API 报 403。
 */
export function requireRoutePermission(
  permission: Permission | readonly Permission[],
  mode: 'any' | 'all' = 'any',
) {
  return () => {
    const user = useAuthStore.getState().auth.user
    if (!evaluateUserPermission(user, permission, mode)) {
      throw redirect({ to: '/403' })
    }
  }
}
