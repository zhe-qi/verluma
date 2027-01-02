import { describe, expect, it } from 'vitest'

import {
  type AdminUserSource,
  buildSoftDeletedIdentity,
  canManageUnassignedDepartmentUser,
  evaluateSuperAdminDisableGuard,
  evaluateUserSelfMutation,
  groupRoleBindingsByUser,
  shouldInvalidateAuthzCacheOnUserUpdate,
  toAdminUser,
} from './logic.ts'

const CREATED_AT = Temporal.Instant.from('2026-11-25T08:30:00Z')
const MEMBER_ROLE_ID = '0195b4e2-0000-7000-8000-000000000301'
const AUDITOR_ROLE_ID = '0195b4e2-0000-7000-8000-000000000302'

const grant = { departmentId: null, source: 'manual', sourceId: 'manual', createdAt: CREATED_AT }
const BASE_USER: AdminUserSource['user'] = {
  id: '0195b4e2-0000-7000-8000-000000000202',
  name: '研发成员',
  email: 'member@verluma.dev',
  username: 'member',
  departmentId: '0195b4e2-0000-7000-8000-000000000002',
  departmentIds: ['0195b4e2-0000-7000-8000-000000000002'],
  memberships: [],
  status: 'active',
  isSuperAdmin: false,
  mustChangePassword: false,
  twoFactorEnabled: false,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
}

function source(overrides: Partial<AdminUserSource> = {}): AdminUserSource {
  return {
    user: BASE_USER,
    departmentCode: 'RD',
    departmentName: '研发中心',
    roleBindings: [
      { ...grant, roleId: MEMBER_ROLE_ID, roleCode: 'member' },
      { ...grant, roleId: AUDITOR_ROLE_ID, roleCode: 'auditor' },
    ],
    ...overrides,
  }
}

describe('users 纯函数核心', () => {
  it('用户列表只返回本人有效头像的站内路径，外链和停用账号省略头像', () => {
    const path = '/api/avatars/' + BASE_USER.id + '/' + MEMBER_ROLE_ID
    const image = 'https://admin.example.com' + path
    expect(toAdminUser(source({ user: { ...BASE_USER, image } })).image).toBe(path)
    expect(
      toAdminUser(source({ user: { ...BASE_USER, image: 'https://example.com/a.jpg' } })),
    ).not.toHaveProperty('image')
    expect(
      toAdminUser(source({ user: { ...BASE_USER, image, status: 'disabled' } })),
    ).not.toHaveProperty('image')
  })

  it('toAdminUser 把 Temporal 转 ISO 字符串并按序摊平角色绑定', () => {
    expect(toAdminUser(source())).toEqual({
      id: BASE_USER.id,
      name: '研发成员',
      email: 'member@verluma.dev',
      username: 'member',
      departmentId: BASE_USER.departmentId,
      departmentIds: BASE_USER.departmentIds,
      memberships: [],
      roleBindings: source().roleBindings.map((binding) => ({
        ...binding,
        createdAt: CREATED_AT.toString(),
      })),
      departmentCode: 'RD',
      departmentName: '研发中心',
      status: 'active',
      isSuperAdmin: false,
      mustChangePassword: false,
      twoFactorEnabled: false,
      roleIds: [MEMBER_ROLE_ID, AUDITOR_ROLE_ID],
      roleCodes: ['member', 'auditor'],
      createdAt: '2026-11-25T08:30:00Z',
      updatedAt: '2026-11-25T08:30:00Z',
    })
  })

  it('toAdminUser 保留契约允许的空值（邮箱 / 未分配部门 / 角色）', () => {
    const dto = toAdminUser(
      source({
        user: { ...BASE_USER, email: null, departmentId: null },
        departmentCode: null,
        departmentName: null,
        roleBindings: [],
      }),
    )

    expect(dto.email).toBeNull()
    expect(dto.departmentId).toBeNull()
    expect(dto.departmentCode).toBeNull()
    expect(dto.departmentName).toBeNull()
    expect(dto.roleIds).toEqual([])
    expect(dto.roleCodes).toEqual([])
  })

  it('groupRoleBindingsByUser 按用户分组且保持 SQL 返回顺序', () => {
    const grouped = groupRoleBindingsByUser([
      { ...grant, userId: 'user-a', roleId: MEMBER_ROLE_ID, roleCode: 'member' },
      { ...grant, userId: 'user-b', roleId: AUDITOR_ROLE_ID, roleCode: 'auditor' },
      { ...grant, userId: 'user-a', roleId: AUDITOR_ROLE_ID, roleCode: 'auditor' },
    ])

    expect(grouped.get('user-a')).toEqual([
      { ...grant, userId: 'user-a', roleId: MEMBER_ROLE_ID, roleCode: 'member' },
      { ...grant, userId: 'user-a', roleId: AUDITOR_ROLE_ID, roleCode: 'auditor' },
    ])
    expect(grouped.get('user-b')).toEqual([
      { ...grant, userId: 'user-b', roleId: AUDITOR_ROLE_ID, roleCode: 'auditor' },
    ])
    expect(grouped.get('user-c')).toBeUndefined()
    expect(groupRoleBindingsByUser([]).size).toBe(0)
  })

  it('evaluateUserSelfMutation 拦截停用自身与非超管修改自身角色，放行合法操作', () => {
    const superAdmin = { id: 'u-1', isSuperAdmin: true }
    const deptAdmin = { id: 'u-2', isSuperAdmin: false }

    expect(
      evaluateUserSelfMutation(superAdmin, 'u-1', {
        kind: 'update_status',
        nextStatus: 'disabled',
      }),
    ).toEqual({ kind: 'deny', why: '禁止停用当前登录账号自身' })
    expect(
      evaluateUserSelfMutation(superAdmin, 'u-1', { kind: 'update_status', nextStatus: 'active' }),
    ).toEqual({ kind: 'allow' })
    expect(
      evaluateUserSelfMutation(superAdmin, 'u-2', {
        kind: 'update_status',
        nextStatus: 'disabled',
      }),
    ).toEqual({ kind: 'allow' })

    expect(evaluateUserSelfMutation(deptAdmin, 'u-2', { kind: 'assign_roles' })).toEqual({
      kind: 'deny',
      why: '禁止修改当前登录账号自身的角色绑定',
    })
    expect(evaluateUserSelfMutation(superAdmin, 'u-1', { kind: 'assign_roles' })).toEqual({
      kind: 'allow',
    })
    expect(evaluateUserSelfMutation(deptAdmin, 'u-3', { kind: 'assign_roles' })).toEqual({
      kind: 'allow',
    })

    expect(evaluateUserSelfMutation(superAdmin, 'u-1', { kind: 'reset_password' })).toEqual({
      kind: 'deny',
      why: '修改本人密码请使用个人密码修改入口',
    })
    expect(evaluateUserSelfMutation(deptAdmin, 'u-2', { kind: 'reset_password' })).toEqual({
      kind: 'deny',
      why: '修改本人密码请使用个人密码修改入口',
    })
    expect(evaluateUserSelfMutation(superAdmin, 'u-1', { kind: 'remove' })).toEqual({
      kind: 'deny',
      why: '禁止删除当前登录账号自身',
    })
    expect(evaluateUserSelfMutation(deptAdmin, 'u-3', { kind: 'reset_password' })).toEqual({
      kind: 'allow',
    })
  })

  it('大小写变体不能绕过自我保护或将同一超管计作多名', () => {
    const actor = { id: BASE_USER.id.replace('b4e', 'B4e'), isSuperAdmin: false }
    const upper = BASE_USER.id.toUpperCase()
    for (const intent of [
      { kind: 'update_status', nextStatus: 'disabled' },
      { kind: 'remove' },
      { kind: 'reset_password' },
      { kind: 'assign_roles' },
    ] as const) {
      expect(evaluateUserSelfMutation(actor, upper, intent).kind).toBe('deny')
    }
    expect(
      evaluateSuperAdminDisableGuard({
        activeSuperAdminIds: [BASE_USER.id, upper],
        disablingUserIds: [actor.id],
      }).kind,
    ).toBe('deny')
  })

  it('buildSoftDeletedIdentity 使用 UUIDv7 随机尾段，同一时间前缀不碰撞', () => {
    const sharedPrefix = '0195b4e2-0000-7000-8000-'
    const first = `${sharedPrefix}000000000001`
    const second = `${sharedPrefix}000000000002`

    const firstIdentity = buildSoftDeletedIdentity('member@verluma.dev', 'member', first)
    const secondIdentity = buildSoftDeletedIdentity('member@verluma.dev', 'member', second)

    expect(firstIdentity.email).toBe('member@verluma.dev.deleted.000000000001')
    expect(firstIdentity.username).toBe('member__del_000000000001')
    expect(firstIdentity.email).not.toBe(secondIdentity.email)
    expect(firstIdentity.username).not.toBe(secondIdentity.username)
    // 取尾段后即使 UUIDv7 时间戳前缀完全相同，软删除标识也保持唯一
    expect(buildSoftDeletedIdentity(null, 'member', first).email).toBeNull()
  })

  it('canManageUnassignedDepartmentUser 仅放行超管或 ALL 数据范围', () => {
    expect(canManageUnassignedDepartmentUser({ isSuperAdmin: true, dataScope: 'SELF_ONLY' })).toBe(
      true,
    )
    expect(canManageUnassignedDepartmentUser({ isSuperAdmin: false, dataScope: 'ALL' })).toBe(true)
    expect(
      canManageUnassignedDepartmentUser({ isSuperAdmin: false, dataScope: 'DEPT_AND_CHILDREN' }),
    ).toBe(false)
    expect(canManageUnassignedDepartmentUser({ isSuperAdmin: false, dataScope: 'DEPT_ONLY' })).toBe(
      false,
    )
    expect(canManageUnassignedDepartmentUser({ isSuperAdmin: false, dataScope: 'SELF_ONLY' })).toBe(
      false,
    )
  })

  it('shouldInvalidateAuthzCacheOnUserUpdate 在状态/部门/昵称/邮箱变更时触发缓存失效', () => {
    expect(shouldInvalidateAuthzCacheOnUserUpdate({})).toBe(false)
    expect(shouldInvalidateAuthzCacheOnUserUpdate({ status: 'disabled' })).toBe(true)
    expect(shouldInvalidateAuthzCacheOnUserUpdate({ departmentId: null })).toBe(true)
    expect(
      shouldInvalidateAuthzCacheOnUserUpdate({ addDepartmentIds: [BASE_USER.departmentId!] }),
    ).toBe(true)
    expect(
      shouldInvalidateAuthzCacheOnUserUpdate({ removeDepartmentIds: [BASE_USER.departmentId!] }),
    ).toBe(true)
    expect(shouldInvalidateAuthzCacheOnUserUpdate({ username: 'renamed' })).toBe(true)
    expect(shouldInvalidateAuthzCacheOnUserUpdate({ name: '新昵称' })).toBe(true)
    expect(shouldInvalidateAuthzCacheOnUserUpdate({ email: 'new@verluma.dev' })).toBe(true)
  })

  it('evaluateSuperAdminDisableGuard 仅在扣减后启用超管归零时拒绝', () => {
    // 当前没有启用超管时，禁用普通用户不应被误判为停用最后一名超管。
    expect(
      evaluateSuperAdminDisableGuard({ activeSuperAdminIds: [], disablingUserIds: ['member-x'] }),
    ).toEqual({ kind: 'allow' })

    // 仍有两名启用超管时禁用其一，剩余 1 名，放行
    expect(
      evaluateSuperAdminDisableGuard({
        activeSuperAdminIds: ['admin-a', 'admin-b'],
        disablingUserIds: ['admin-a'],
      }),
    ).toEqual({ kind: 'allow' })

    // 仅剩一名启用超管时将其禁用，扣减后归零，拒绝
    expect(
      evaluateSuperAdminDisableGuard({
        activeSuperAdminIds: ['admin-a'],
        disablingUserIds: ['admin-a'],
      }),
    ).toEqual({
      kind: 'deny',
      why: '禁止停用最后一名启用状态的超级管理员，否则系统将失去全部管理入口',
    })

    // 目标不含当前启用超管（非超管或已禁用超管），不改变启用超管数，放行
    expect(
      evaluateSuperAdminDisableGuard({
        activeSuperAdminIds: ['admin-a'],
        disablingUserIds: ['member-x'],
      }),
    ).toEqual({ kind: 'allow' })

    // 批量禁用中同时命中启用超管与其他用户，仅启用超管计入扣减
    expect(
      evaluateSuperAdminDisableGuard({
        activeSuperAdminIds: ['admin-a', 'admin-b'],
        disablingUserIds: ['admin-a', 'member-x'],
      }),
    ).toEqual({ kind: 'allow' })

    // 批量禁用全部启用超管，拒绝
    expect(
      evaluateSuperAdminDisableGuard({
        activeSuperAdminIds: ['admin-a', 'admin-b'],
        disablingUserIds: ['admin-a', 'admin-b', 'member-x'],
      }),
    ).toMatchObject({ kind: 'deny' })
  })
})
