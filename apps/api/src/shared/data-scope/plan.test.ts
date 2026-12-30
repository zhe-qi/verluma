import { describe, expect, it } from 'vitest'

import { hasDepartmentScope } from '#testing/module-availability'
import type { DataScopeType } from '@verluma/contract/enums'

import {
  isDataScopeReachable,
  canAccessRow,
  resolveDataScope,
  evaluateGrantAuthority,
  evaluateTargetUserAuthority,
  explainScopeGrants,
  prepareGrantActor,
} from './plan.ts'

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
    expect(isDataScopeReachable({ ...actor, roles: [...valid.roles, grant] }, true)).toBe(false)
    const overridden = {
      ...grant,
      dataScope: 'DEPT_ONLY',
      permissions: ['user:read'],
      scopeOverrides: [
        { permission: 'user:read', dataScope: 'DEPT_AND_CHILDREN', customDepartmentIds: [] },
      ],
    } as const
    expect(isDataScopeReachable({ ...actor, roles: [overridden] }, true)).toBe(false)
    expect(
      isDataScopeReachable(
        { ...actor, roles: [{ ...overridden, subtreeDepartmentIds: ['rd'] }] },
        true,
      ),
    ).toBe(true)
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

  it('诊断按任职过滤授权，逐项标出来源、覆盖和多部门命中情况', () => {
    const delegated = {
      ...supervisor,
      source: 'position',
      sourceId: 'lead',
      scopeOverrides: [
        { permission: 'user:read', dataScope: 'DEPT_ONLY', customDepartmentIds: [] },
      ],
    } as const
    const principal = {
      ...actor,
      roles: [delegated, reader, { ...reader, departmentId: 'former' }],
    }
    expect(
      explainScopeGrants(principal, 'user:read', { departmentIds: ['ops', 'product'] }),
    ).toEqual([
      {
        permission: 'user:read',
        roleCode: 'supervisor',
        departmentId: 'rd',
        source: 'position',
        sourceId: 'lead',
        dataScope: 'DEPT_ONLY',
        overridden: true,
        matched: false,
      },
      {
        permission: 'user:read',
        roleCode: 'reader',
        departmentId: 'product',
        source: 'manual',
        sourceId: 'manual',
        dataScope: 'DEPT_ONLY',
        overridden: false,
        matched: true,
      },
    ])
    expect(explainScopeGrants(principal, 'user:write', { departmentId: 'rd-1' })).toMatchObject([
      { dataScope: 'DEPT_AND_CHILDREN', overridden: false, matched: true },
    ])
    expect(
      explainScopeGrants(principal, 'user:read', { departmentId: 'rd-1' }).map(
        (row) => row.matched,
      ),
    ).toEqual([false, false])
    expect(
      explainScopeGrants(principal, 'user:read', { ownerId: actor.id }).map((row) => row.matched),
    ).toEqual([true, true])
  })

  it('全局授权仅接受手工来源，多项全局权限取交集后仍可访问任意行', () => {
    const global = {
      ...membership('ALL').roles[0]!,
      permissions: ['user:read', 'user:write'],
      source: 'manual',
    } as const
    const principal = { ...actor, roles: [global] }
    const actions = ['user:read', 'user:write'] as const
    expect(resolveDataScope(principal, actions)).toEqual({ kind: 'ALL' })
    expect(canAccessRow(principal, actions, {})).toBe(true)
    expect(explainScopeGrants(principal, 'user:read', {})).toMatchObject([
      { departmentId: null, matched: true },
    ])
    expect(
      resolveDataScope({ ...actor, roles: [{ ...global, source: 'position' }] }, actions),
    ).toEqual({ kind: 'NONE' })
    expect(
      resolveDataScope({ ...actor, roles: [global, supervisor] }, ['user:read', 'role:read']),
    ).toEqual({ kind: 'NONE' })
  })

  it('单部门和交集均按目标的全部任职判断，任一匹配即可', () => {
    const local = { ...actor, roles: [reader] }
    expect(resolveDataScope(local, ['user:read'])).toEqual({
      kind: 'DEPT',
      ownerId: actor.id,
      departmentId: 'product',
    })
    expect(canAccessRow(local, ['user:read'], { departmentIds: ['ops', 'product'] })).toBe(true)
    expect(canAccessRow(local, ['user:read'], { departmentIds: ['ops'] })).toBe(false)
    expect(
      canAccessRow(actor, ['user:write', 'user:read'], { departmentIds: ['ops', 'rd-1'] }),
    ).toBe(true)
    expect(canAccessRow(actor, ['user:write', 'user:read'], { departmentIds: ['product'] })).toBe(
      false,
    )
  })

  it('停用超管和缺少操作权限的本人均不能通过目标用户检查', () => {
    const target = { id: actor.id, isSuperAdmin: false, roles: [] }
    const check = (principal: Parameters<typeof prepareGrantActor>[0]) =>
      evaluateTargetUserAuthority(prepareGrantActor(principal), target, 'user:write')
    const denied = { allowed: false, reason: '当前账号无权执行该管理操作' }
    expect(check({ ...actor, isDisabled: true, isSuperAdmin: true })).toEqual(denied)
    expect(check({ ...actor, roles: [reader] })).toEqual(denied)
    expect(check(actor)).toEqual({ allowed: true })
  })

  it('超管转授权仍受停用状态和部门绑定约束', () => {
    const admin = { ...actor, isSuperAdmin: true }
    const grant = prepareGrantActor(admin)
    const role = { ...reader, targetDepartmentId: null }
    expect(evaluateGrantAuthority(grant, role, 'user:write')).toEqual({
      allowed: false,
      reason: '本部门和部门子树角色必须指定适用部门',
    })
    expect(
      evaluateGrantAuthority(
        grant,
        { ...role, dataScope: 'ALL', targetDepartmentId: 'rd' },
        'user:write',
      ).allowed,
    ).toBe(false)
    const global = { ...role, dataScope: 'ALL' } as const
    expect(evaluateGrantAuthority(grant, global, 'user:write')).toEqual({ allowed: true })
    expect(
      evaluateGrantAuthority(
        prepareGrantActor({ ...admin, isDisabled: true }),
        global,
        'user:write',
      ),
    ).toEqual({ allowed: false, reason: '账号已停用' })
  })

  it('裁剪部门模块后维护角色时部门范围降为本人，全局范围仍不可越权授予', () => {
    const role = { permissions: ['user:read'], dataScope: 'SELF_ONLY', scopeOverrides: [] } as const
    const principal = {
      ...actor,
      departmentId: null,
      departmentIds: [],
      roles: [{ ...membership('SELF_ONLY').roles[0]!, ...role }],
    }
    const grantor = { ...prepareGrantActor(principal), departmentsInstalled: false }
    expect(
      evaluateGrantAuthority(grantor, { ...role, dataScope: 'DEPT_ONLY' }, 'user:read').allowed,
    ).toBe(true)
    expect(
      evaluateGrantAuthority(grantor, { ...role, dataScope: 'ALL' }, 'user:read').allowed,
    ).toBe(false)
    expect(evaluateGrantAuthority(grantor, role, 'user:write')).toEqual({
      allowed: false,
      reason: '当前账号无权执行该管理操作',
    })
  })

  it('转授权检查每个权限的覆盖范围，空角色按管理操作检查默认范围', () => {
    const grantor = prepareGrantActor(actor)
    const role = {
      dataScope: 'SELF_ONLY',
      permissions: ['user:read', 'user:write'],
      scopeOverrides: [],
    } as const
    expect(evaluateGrantAuthority(grantor, role, 'user:write')).toEqual({ allowed: true })
    expect(
      evaluateGrantAuthority(
        grantor,
        {
          ...role,
          scopeOverrides: [
            { permission: 'user:read', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
            { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
          ],
        },
        'user:write',
      ).allowed,
    ).toBe(false)
    expect(
      evaluateGrantAuthority(grantor, { ...role, permissions: [], dataScope: 'ALL' }, 'user:write')
        .allowed,
    ).toBe(false)
    expect(
      evaluateGrantAuthority(
        grantor,
        { ...role, permissions: ['user:read', 'role:write'] },
        'user:write',
      ),
    ).toEqual({ allowed: false, reason: '禁止授予当前账号未持有的权限点：role:write' })
  })

  it.runIf(hasDepartmentScope)(
    '目标用户的自定义角色须明确部门且全部可见，不能只检查首个角色',
    () => {
      const grantor = prepareGrantActor(actor)
      const check = (customDepartmentIds: string[]) =>
        evaluateTargetUserAuthority(
          grantor,
          {
            id: 'other',
            isSuperAdmin: false,
            roles: [
              { permissions: ['user:write'], dataScope: 'SELF_ONLY', scopeOverrides: [] },
              {
                permissions: ['user:write'],
                dataScope: 'CUSTOM',
                customDepartmentIds,
                scopeOverrides: [],
              },
            ],
          },
          'user:write',
        )
      expect(check(['rd', 'rd-1'])).toEqual({ allowed: true })
      for (const ids of [[], ['rd', 'product']]) {
        expect(check(ids)).toEqual({
          allowed: false,
          reason: '禁止操作持有超出当前账号可见范围自定义部门角色的目标用户',
        })
      }
    },
  )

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
