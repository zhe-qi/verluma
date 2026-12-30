import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { requireRoutePermission } from '@/app/routing/route-guard'
import { isLocalSuperAdmin, useAuthStore } from '@/stores/auth-store'
import { redirect } from '@tanstack/react-router'

export function requireEnterpriseAdmin() {
  requireRoutePermission('user:write')()
  if (!departmentsInstalled || !isLocalSuperAdmin(useAuthStore.getState().auth.user)) {
    throw redirect({ to: '/403' })
  }
}
