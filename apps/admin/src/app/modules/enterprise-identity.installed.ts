import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import type { NavLink } from '@/components/layout/types'
import { m } from '@/paraglide/messages.js'
import { Network } from 'lucide-react'
import { lazy } from 'react'

export const EnterpriseRecovery = lazy(() => import('@/features/auth/enterprise-identity/recovery'))
export const EnterpriseLogin = lazy(() => import('@/features/auth/enterprise-identity'))
export const managedSignInLabel = m.enterprise_identity_login_managed
export const managedEnrollHint = m.enterprise_identity_login_enroll

export const enterpriseStepUpLabels: [string, () => string][] = [
  ['enterpriseIdentity.approveRecovery', m.enterprise_identity_recovery_review],
  ['enterpriseIdentity.connect', m.enterprise_identity_connect],
  ['enterpriseIdentity.confirm', m.enterprise_identity_apply],
  ['enterpriseIdentity.reconcile', m.enterprise_identity_reconcile],
  ['enterpriseIdentity.resume', m.enterprise_identity_resume],
  ['enterpriseIdentity.rotate', m.enterprise_identity_rotate],
]

export function enterpriseIdentityNavItems(): NavLink[] {
  return departmentsInstalled
    ? [
        {
          title: m.nav_enterprise_identity(),
          url: '/system/enterprise-identity',
          icon: Network,
          permission: 'user:write',
          localSuperAdminOnly: true,
        },
      ]
    : []
}
