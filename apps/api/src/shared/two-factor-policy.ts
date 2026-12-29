import type { AppEnv } from '#infra/env'

import type { AuthenticatedUser } from './request-context.ts'

export type TwoFactorPolicy = Partial<Pick<AppEnv, 'AUTH_2FA_POLICY' | 'AUTH_2FA_ROLES'>>

/** 托管账号只能走企业登录后的首次强制绑定，本地账号由部署策略开放。 */
export function twoFactorAvailable(
  user: Pick<AuthenticatedUser, 'enterpriseManaged'>,
  policy?: TwoFactorPolicy,
) {
  return (
    user.enterpriseManaged === true ||
    policy?.AUTH_2FA_POLICY === 'optional' ||
    policy?.AUTH_2FA_POLICY === 'super-admin' ||
    policy?.AUTH_2FA_POLICY === 'all'
  )
}

export function hasMandatoryEnrollment(policy?: TwoFactorPolicy) {
  return (
    policy?.AUTH_2FA_POLICY === 'all' ||
    policy?.AUTH_2FA_POLICY === 'super-admin' ||
    Boolean(policy?.AUTH_2FA_ROLES?.length)
  )
}

/** 角色来自实时主体，仅包含生效且未删除的角色。 */
export function requiresTwoFactor(
  user: Pick<AuthenticatedUser, 'isSuperAdmin' | 'roles' | 'enterpriseManaged'>,
  policy?: TwoFactorPolicy,
) {
  return (
    user.enterpriseManaged === true ||
    policy?.AUTH_2FA_POLICY === 'all' ||
    (policy?.AUTH_2FA_POLICY === 'super-admin' && user.isSuperAdmin) ||
    user.roles.some((role) => policy?.AUTH_2FA_ROLES?.includes(role.code))
  )
}
