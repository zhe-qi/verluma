import { describe, expect, it } from 'vitest'

import { evaluateUserPermission, type AuthzSubject } from './can'

const subject: AuthzSubject = {
  isSuperAdmin: false,
  permissions: ['dict:read', 'role:write'],
}

describe('evaluateUserPermission', () => {
  it('未登录用户（null）一律拒绝', () => {
    expect(evaluateUserPermission(null)).toBe(false)
    expect(evaluateUserPermission(null, 'dict:read')).toBe(false)
  })

  it('未传 permission 时默认放行', () => {
    expect(evaluateUserPermission(subject)).toBe(true)
  })

  it('超级管理员直通任意权限点', () => {
    const superAdmin: AuthzSubject = { isSuperAdmin: true, permissions: [] }
    expect(evaluateUserPermission(superAdmin, 'role:write')).toBe(true)
    expect(evaluateUserPermission(superAdmin, ['dict:read', 'role:write'], 'all')).toBe(true)
  })

  it('空权限数组按无条件放行', () => {
    expect(evaluateUserPermission(subject, [])).toBe(true)
    expect(evaluateUserPermission(subject, [], 'all')).toBe(true)
  })

  it('单权限命中与未命中', () => {
    expect(evaluateUserPermission(subject, 'dict:read')).toBe(true)
    expect(evaluateUserPermission(subject, 'param:write')).toBe(false)
  })

  it('多权限默认 any 模式：命中任一即放行', () => {
    expect(evaluateUserPermission(subject, ['param:write', 'dict:read'])).toBe(true)
    expect(evaluateUserPermission(subject, ['param:write', 'user:write'])).toBe(false)
  })

  it('多权限 all 模式：须全部命中', () => {
    expect(evaluateUserPermission(subject, ['dict:read', 'role:write'], 'all')).toBe(true)
    expect(evaluateUserPermission(subject, ['dict:read', 'param:write'], 'all')).toBe(false)
  })
})
