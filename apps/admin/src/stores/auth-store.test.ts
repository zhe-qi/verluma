import { describe, expect, it } from 'vitest'

import type { AuthMeOutput } from '@verluma/contract'

import { useAuthStore } from './auth-store'

describe('useAuthStore', () => {
  it('sets and resets AuthMe profile cleanly', () => {
    const profile: AuthMeOutput = {
      user: {
        id: '0195b4e2-0000-7000-8000-000000000201',
        email: 'admin@verluma.dev',
        username: 'admin',
        name: '系统超管',
        avatarUrl: null,
        status: 'active',
        mustChangePassword: false,
        twoFactorEnabled: false,
        createdAt: '2026-11-25T00:00:00Z',
      },
      department: {
        id: '0195b4e2-0000-7000-8000-000000000001',
        code: 'HQ',
        name: '总公司',
      },
      roles: ['super_admin'],
      permissions: ['dict:read'],
      isSuperAdmin: true,
    }

    useAuthStore.getState().auth.setProfile(profile)

    expect(useAuthStore.getState().auth.user?.name).toBe('系统超管')
    expect(useAuthStore.getState().auth.user?.isSuperAdmin).toBe(true)
    expect(useAuthStore.getState().auth.user?.twoFactorAvailable).toBe(false)
    useAuthStore.getState().auth.setProfile({ ...profile, twoFactorAvailable: true })
    expect(useAuthStore.getState().auth.user?.twoFactorAvailable).toBe(true)

    useAuthStore.getState().auth.reset()
    expect(useAuthStore.getState().auth.user).toBeNull()
  })
})
