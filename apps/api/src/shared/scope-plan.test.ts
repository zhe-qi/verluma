import { describe, expect, it } from 'vitest'

import type { DataScopeType } from '@verluma/contract/enums'

import { isDataScopeReachable } from './scope-plan.ts'

const DATA_SCOPES = [
  'ALL',
  'SELF_ONLY',
  'DEPT_ONLY',
  'DEPT_AND_CHILDREN',
  'CUSTOM',
] as const satisfies readonly DataScopeType[]

const emptyMembership = { departmentId: null, visibleDepartmentIds: [] }

describe('缓存主体数据范围的可达性', () => {
  it('未安装部门模块时只承认回源路径能派生的 ALL / SELF_ONLY', () => {
    expect(
      DATA_SCOPES.filter((scope) =>
        isDataScopeReachable({ ...emptyMembership, dataScope: scope }, false),
      ),
    ).toEqual(['ALL', 'SELF_ONLY'])
  })

  it.each(['ALL', 'SELF_ONLY'] as const)('裁剪部门后拒绝 %s 主体残留的旧部门字段', (dataScope) => {
    for (const stale of [
      { departmentId: 'old' },
      { departmentName: '旧部门' },
      { visibleDepartmentIds: ['old'] },
      { subtreeDepartmentIds: ['old'] },
    ]) {
      expect(isDataScopeReachable({ ...emptyMembership, dataScope, ...stale }, false)).toBe(false)
    }
  })

  it('安装部门模块后部门族范围可达，缓存主体无需回源', () => {
    expect(
      DATA_SCOPES.filter((scope) =>
        isDataScopeReachable({ ...emptyMembership, dataScope: scope }, true),
      ),
    ).toEqual([...DATA_SCOPES])
  })
})
