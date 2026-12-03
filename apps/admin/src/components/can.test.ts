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

  it('严格消费后端 Cedar 求值返回的 permissions，即使超管标记为 true 也不在前端绕过缺失权限', () => {
    const restrictedSuperAdmin: AuthzSubject = { isSuperAdmin: true, permissions: ['dict:read'] }
    expect(evaluateUserPermission(restrictedSuperAdmin, 'dict:read')).toBe(true)
    expect(evaluateUserPermission(restrictedSuperAdmin, 'role:write')).toBe(false)
    expect(evaluateUserPermission(restrictedSuperAdmin, ['dict:read', 'role:write'], 'all')).toBe(
      false,
    )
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
