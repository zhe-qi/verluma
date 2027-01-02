import { describe, expect, it } from 'vitest'

import { toAuthMe } from './logic.ts'

const AT = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)

describe('auth toAuthMe 纯函数核心', () => {
  it('统一回落到默认头像（image=null）、序列化 createdAt、拼装部门并按授权顺序去重角色和权限点', () => {
    const result = toAuthMe(
      {
        user: {
          id: 'user-1',
          image: 'https://example.com/external.jpg',
          email: 'member@verluma.dev',
          username: 'member',
          name: '研发成员',
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          createdAt: AT,
        },
        department: { id: 'dept-1', code: 'engineering', name: '研发部' },
      },
      {
        isSuperAdmin: false,
        roles: [
          { code: 'admin', permissions: ['user:read', 'user:write'] },
          { code: 'auditor', permissions: ['user:read', 'audit:read'] },
          { code: 'admin', permissions: ['user:read', 'user:write'] },
        ],
      },
      undefined,
      'https://admin.example.com',
    )

    expect(result.user.image).toBeNull()
    expect(result.user.createdAt).toBe(AT.toString())
    expect(result.department).toEqual({ id: 'dept-1', code: 'engineering', name: '研发部' })
    expect(result.roles).toEqual(['admin', 'auditor'])
    expect(result.permissions).toEqual(['user:read', 'user:write', 'audit:read'])
    expect(result).not.toHaveProperty('dataScope')
    expect(result.isSuperAdmin).toBe(false)
  })

  it('部门与头像缺失时统一返回 null，空角色集去重为空数组', () => {
    const result = toAuthMe(
      {
        user: {
          id: 'user-2',
          email: 'ops@verluma.dev',
          username: 'ops',
          name: '运维',
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          createdAt: AT,
        },
        department: null,
      },
      { isSuperAdmin: true, roles: [] },
    )

    expect(result.department).toBeNull()
    expect(result.user.image).toBeNull()
    expect(result.roles).toEqual([])
    expect(result.permissions).toEqual([])
    expect(result.isSuperAdmin).toBe(true)
  })

  it('显式传入 Cedar 求值后的权限清单时，覆盖原始角色权限拼接结果', () => {
    const result = toAuthMe(
      {
        user: {
          id: 'user-3',
          email: 'admin@verluma.dev',
          username: 'admin',
          name: '超管',
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          createdAt: AT,
        },
        department: null,
      },
      {
        isSuperAdmin: true,
        roles: [{ code: 'member', permissions: ['dict:read'] }],
      },
      ['dict:read', 'param:read'],
    )

    expect(result.permissions).toEqual(['dict:read', 'param:read'])
  })
})
