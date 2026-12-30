import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { enterpriseIdentityNavItems } from '@/app/modules/enterprise-identity.gen'
import { filterNavItems } from '@/components/layout/navigation'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { isRedirect } from '@tanstack/react-router'
import { expect, it, onTestFinished } from 'vitest'

import { requireEnterpriseAdmin } from './access'

it('仅安装部门模块且本地超管持有用户写权时展示入口并允许直达', () => {
  const { auth } = useAuthStore.getState()
  onTestFinished(() => useAuthStore.setState({ auth }))
  const admin: AdminAuthProfile = {
    id: 'admin',
    name: '本地管理员',
    username: 'admin',
    isSuperAdmin: true,
    permissions: ['user:write'],
    departmentName: null,
    avatarUrl: null,
    mustChangePassword: false,
    twoFactorEnabled: true,
    roles: [],
  }
  const items = enterpriseIdentityNavItems()
  for (const user of [
    null,
    { ...admin, permissions: [] },
    { ...admin, isSuperAdmin: false },
    { ...admin, enterpriseManaged: true },
    admin,
  ]) {
    useAuthStore.setState({ auth: { ...auth, user } })
    const allowed = user === admin && departmentsInstalled
    expect(filterNavItems(items, user, true).map((item) => item.url)).toEqual(
      allowed ? ['/system/enterprise-identity'] : [],
    )
    let redirected = false
    try {
      requireEnterpriseAdmin()
    } catch (error) {
      if (!isRedirect(error)) {
        throw error
      }
      redirected = error.options.to === '/403'
    }
    expect(redirected).toBe(!allowed)
  }
})
