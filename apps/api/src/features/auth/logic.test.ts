import { describe, expect, it } from 'vitest'

import { parseStoredAvatarImage, toAuthMe } from './logic.ts'

const AT = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)

describe('auth parseStoredAvatarImage 头像入库值解析', () => {
  it('空值视为未设置，avatars/ 对象键与历史外部 URL 分别识别', () => {
    expect(parseStoredAvatarImage(null)).toEqual({ kind: 'none' })
    expect(parseStoredAvatarImage('   ')).toEqual({ kind: 'none' })
    expect(parseStoredAvatarImage('avatars/2026/01/0195b4e2-0000-7000-8000-000000000999')).toEqual({
      kind: 'object_key',
      objectKey: 'avatars/2026/01/0195b4e2-0000-7000-8000-000000000999',
    })
    expect(parseStoredAvatarImage('https://cdn.verluma.dev/avatar.png')).toEqual({
      kind: 'external_url',
      url: 'https://cdn.verluma.dev/avatar.png',
    })
  })

  it('非头像前缀与路径穿越不会被视为头像对象键', () => {
    expect(parseStoredAvatarImage('uploads/2026/01/avatar.png').kind).toBe('external_url')
    expect(parseStoredAvatarImage('avatars/../secret.png').kind).toBe('external_url')
  })
})

describe('auth toAuthMe 纯函数核心', () => {
  it('映射 image → avatarUrl、序列化 createdAt、拼装部门并按角色顺序去重权限点', () => {
    const result = toAuthMe(
      {
        user: {
          id: 'user-1',
          email: 'member@verluma.dev',
          username: null,
          name: '研发成员',
          image: 'https://cdn.verluma.dev/avatar.png',
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          createdAt: AT,
        },
        department: { id: 'dept-1', code: 'engineering', name: '研发部' },
      },
      {
        dataScope: 'DEPT_ONLY',
        isSuperAdmin: false,
        roles: [
          { code: 'admin', permissions: ['user:read', 'user:write'] },
          { code: 'auditor', permissions: ['user:read', 'audit:read'] },
        ],
      },
    )

    expect(result.user.avatarUrl).toBe('https://cdn.verluma.dev/avatar.png')
    expect(result.user.createdAt).toBe(AT.toString())
    expect(result.department).toEqual({ id: 'dept-1', code: 'engineering', name: '研发部' })
    expect(result.roles).toEqual(['admin', 'auditor'])
    expect(result.permissions).toEqual(['user:read', 'user:write', 'audit:read'])
    expect(result.dataScope).toBe('DEPT_ONLY')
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
          image: null,
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          createdAt: AT,
        },
        department: null,
      },
      { dataScope: 'SELF_ONLY', isSuperAdmin: true, roles: [] },
    )

    expect(result.department).toBeNull()
    expect(result.user.avatarUrl).toBeNull()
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
          image: null,
          status: 'active',
          mustChangePassword: false,
          twoFactorEnabled: false,
          createdAt: AT,
        },
        department: null,
      },
      {
        dataScope: 'ALL',
        isSuperAdmin: true,
        roles: [{ code: 'member', permissions: ['dict:read'] }],
      },
      null,
      ['dict:read', 'param:read'],
    )

    expect(result.permissions).toEqual(['dict:read', 'param:read'])
  })
})
