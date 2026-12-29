import { describe, expect, it } from 'vitest'

import { hasDepartmentScope } from '#testing/module-availability'
import type { DataScopeType } from '@verluma/contract/enums'

import {
  isDataScopeReachable,
  canAccessRow,
  resolveDataScope,
  evaluateGrantAuthority,
  prepareGrantActor,
} from './scope-plan.ts'

const DATA_SCOPES = [
  'ALL',
  'SELF_ONLY',
  'DEPT_ONLY',
  'DEPT_AND_CHILDREN',
  'CUSTOM',
] as const satisfies readonly DataScopeType[]

function membership(dataScope: DataScopeType) {
  return {
    departmentId: null,
    roles: [
      {
        id: 'r',
        code: 'member',
        permissions: [],
        dataScope,
        customDepartmentIds: [],
        scopeOverrides: [],
      },
    ],
  }
}

describe('缓存主体数据范围的可达性', () => {
  it('未安装部门模块时只承认回源路径能派生的 ALL / SELF_ONLY', () => {
    expect(DATA_SCOPES.filter((scope) => isDataScopeReachable(membership(scope), false))).toEqual([
      'ALL',
      'SELF_ONLY',
    ])
  })

  it.each(['ALL', 'SELF_ONLY'] as const)('裁剪部门后拒绝 %s 主体残留的旧部门字段', (dataScope) => {
    for (const stale of [
      { departmentId: 'old' },
      { departmentName: '旧部门' },
      { roles: [{ ...membership(dataScope).roles[0]!, customDepartmentIds: ['old'] }] },
      {
        roles: [
          {
            ...membership(dataScope).roles[0]!,
            scopeOverrides: [
              {
                permission: 'user:read' as const,
                dataScope: 'CUSTOM' as const,
                customDepartmentIds: ['old'],
              },
            ],
          },
        ],
      },
      { departmentIds: ['old'] },
      { roles: [{ ...membership(dataScope).roles[0]!, departmentId: 'old' }] },
    ]) {
      expect(isDataScopeReachable({ ...membership(dataScope), ...stale }, false)).toBe(false)
    }
  })

  it('即使安装部门模块，缺少明确任职的部门角色也不能从缓存恢复', () => {
    expect(DATA_SCOPES.filter((scope) => isDataScopeReachable(membership(scope), true))).toEqual([
      'ALL',
      'SELF_ONLY',
      'CUSTOM',
    ])
    const grant = { ...membership('DEPT_AND_CHILDREN').roles[0]!, departmentId: 'rd' }
    const actor = { departmentId: 'rd', departmentIds: ['rd'] }
    expect(isDataScopeReachable({ ...actor, roles: [grant] }, true)).toBe(false)
    const valid = { ...actor, roles: [{ ...grant, subtreeDepartmentIds: ['rd'] }] }
    expect(isDataScopeReachable(valid, true)).toBe(true)
    expect(isDataScopeReachable(valid, false)).toBe(false)
  })
})

describe('逐操作合并角色', () => {
  const manager = {
    id: 'manager',
    departmentId: 'hz',
    isDisabled: false,
    isSuperAdmin: false,
    departmentIds: ['hz'],
    roles: [
      {
        id: 'audit',
        code: 'audit',
        dataScope: 'ALL',
        customDepartmentIds: [],
        scopeOverrides: [],
        permissions: ['user:read'],
      },
      {
        id: 'sales',
        code: 'sales',
        departmentId: 'hz',
        subtreeDepartmentIds: ['hz', 'hz-1'],
        dataScope: 'DEPT_AND_CHILDREN',
        customDepartmentIds: [],
        scopeOverrides: [],
        permissions: ['user:read', 'user:write'],
      },
    ],
  } as const
  it('新增全公司只读授权不能扩大修改权或转授权', () => {
    expect(canAccessRow(manager, 'user:read', { departmentId: 'sh' })).toBe(true)
    expect(canAccessRow(manager, 'user:write', { departmentId: 'sh' })).toBe(false)
    expect(canAccessRow(manager, 'user:write', { departmentId: 'hz-1' })).toBe(true)
    expect(
      evaluateGrantAuthority(
        prepareGrantActor(manager),
        { dataScope: 'ALL', permissions: ['user:write'], scopeOverrides: [] },
        'user:write',
      ).allowed,
    ).toBe(false)
  })
  it('不同自定义角色按操作隔离，同一操作取并集，部门不自动展开', () => {
    const read = { ...manager.roles[0], dataScope: 'CUSTOM', customDepartmentIds: ['hz'] } as const
    const write = {
      ...manager.roles[0],
      dataScope: 'CUSTOM',
      customDepartmentIds: ['sh'],
      permissions: ['user:write'],
    } as const
    const split = { ...manager, roles: [read, write] }
    for (const departmentId of ['hz', 'sh', 'sh-1', 'hz-1', 'bj']) {
      expect(canAccessRow(split, 'user:read', { departmentId })).toBe(departmentId === 'hz')
      expect(canAccessRow(split, 'user:write', { departmentId })).toBe(departmentId === 'sh')
    }
    const both = ['user:read', 'user:write'] as const
    expect(resolveDataScope(split, both)).toEqual({ kind: 'SELF', ownerId: manager.id })
    expect(canAccessRow(split, both, {})).toBe(false)
    expect(canAccessRow(split, both, { ownerId: manager.id })).toBe(true)
    const joined = {
      ...split,
      roles: [read, write, { ...write, id: 'extra', customDepartmentIds: ['hz'] }],
    }
    expect(resolveDataScope(joined, 'user:write')).toEqual({
      kind: 'DEPT_SET',
      ownerId: manager.id,
      departmentIds: ['sh', 'hz'],
    })
    expect(canAccessRow(joined, 'user:write', { departmentId: 'bj' })).toBe(false)
    expect(canAccessRow(joined, both, { departmentId: 'hz' })).toBe(true)
    expect(canAccessRow(joined, both, { departmentId: 'sh' })).toBe(false)
  })
  it('单项覆盖不产生授权，不收窄其他角色，停用账号无超管例外', () => {
    const actor = {
      ...manager,
      roles: [
        {
          ...manager.roles[0],
          scopeOverrides: [
            { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
            { permission: 'user:read', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
          ],
        },
        manager.roles[1],
      ],
    } as const
    expect(canAccessRow(actor, 'user:write', { departmentId: 'sh' })).toBe(false)
    expect(canAccessRow(actor, 'user:read', { departmentId: 'hz-1' })).toBe(true)
    expect(
      resolveDataScope({ ...actor, isSuperAdmin: true, isDisabled: true }, 'user:read'),
    ).toEqual({ kind: 'NONE' })
    expect(resolveDataScope(actor, [])).toEqual({ kind: 'NONE' })
  })
  it('无授权时即使本人也无权，多个必要权限取交集', () => {
    expect(resolveDataScope(manager, 'role:read')).toEqual({ kind: 'NONE' })
    expect(canAccessRow(manager, ['user:read', 'role:read'], { ownerId: manager.id })).toBe(false)
    expect(canAccessRow(manager, ['user:read', 'user:write'], { departmentId: 'sh' })).toBe(false)
  })
})

describe('同一员工的多个任职与授权来源', () => {
  const supervisor = {
    id: 'supervisor',
    code: 'supervisor',
    dataScope: 'DEPT_AND_CHILDREN',
    permissions: ['user:read', 'user:write'],
    departmentId: 'rd',
    subtreeDepartmentIds: ['rd', 'rd-1'],
    customDepartmentIds: [],
    scopeOverrides: [],
  } as const
  const reader = {
    ...supervisor,
    id: 'reader',
    code: 'reader',
    permissions: ['user:read'],
    departmentId: 'product',
    dataScope: 'DEPT_ONLY',
    subtreeDepartmentIds: [],
  } as const
  const actor = {
    id: 'employee',
    departmentId: 'rd',
    departmentIds: ['rd', 'product', 'ops'],
    roles: [supervisor, reader],
    isDisabled: false,
    isSuperAdmin: false,
  } as const

  it('研发主管兼产品成员，查看按操作合并，写入、交集和转授权只覆盖研发子树', () => {
    expect(resolveDataScope(actor, 'user:read')).toEqual({
      kind: 'DEPT_SET',
      ownerId: actor.id,
      departmentIds: ['rd', 'rd-1', 'product'],
    })
    for (const departmentId of ['rd', 'rd-1', 'product', 'ops']) {
      const row = { ownerId: 'other', departmentId }
      const managed = departmentId.startsWith('rd')
      expect(canAccessRow(actor, 'user:read', row)).toBe(departmentId !== 'ops')
      expect(canAccessRow(actor, ['user:read', 'user:write'], row)).toBe(managed)
      expect(
        evaluateGrantAuthority(
          prepareGrantActor(actor),
          {
            ...supervisor,
            permissions: ['user:read'],
            targetDepartmentId: departmentId,
          },
          'user:write',
        ).allowed,
      ).toBe(hasDepartmentScope && managed)
    }
    expect(canAccessRow(actor, 'user:write', { ownerId: actor.id, departmentId: 'ops' })).toBe(true)
  })

  it('多个 DEPT_ONLY 形成集合，两个独立子树共用同一角色也保留各自闭合性', () => {
    const local = { ...actor, roles: [reader, { ...reader, departmentId: 'ops' }] }
    expect(resolveDataScope(local, 'user:read')).toEqual({
      kind: 'DEPT_SET',
      ownerId: actor.id,
      departmentIds: ['product', 'ops'],
    })
    const second = { ...supervisor, departmentId: 'ops', subtreeDepartmentIds: ['ops', 'ops-1'] }
    const manager = { ...actor, roles: [supervisor, second] }
    for (const departmentId of ['ops-1', 'rd-1']) {
      expect(canAccessRow(manager, 'user:write', { departmentId })).toBe(true)
      expect(
        evaluateGrantAuthority(
          prepareGrantActor(manager),
          {
            ...supervisor,
            targetDepartmentId: departmentId,
          },
          'user:write',
        ).allowed,
      ).toBe(hasDepartmentScope)
    }
  })

  it('缺少适用部门、已离任或绑定越权角色时整条授权失效，禁止套用主部门', () => {
    for (const invalid of [
      { ...reader, departmentId: null },
      { ...reader, departmentId: 'departed' },
      { ...reader, dataScope: 'ALL' as const },
      { ...reader, permissions: ['user:read', 'role:write'] as const },
    ]) {
      expect(resolveDataScope({ ...actor, roles: [invalid] }, 'user:read')).toEqual({
        kind: 'NONE',
      })
    }
  })
})
