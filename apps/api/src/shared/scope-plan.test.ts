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

describe('缓存主体数据范围的可达性', () => {
  it('未安装部门模块时只承认回源路径能派生的 ALL / SELF_ONLY', () => {
    expect(DATA_SCOPES.filter((scope) => isDataScopeReachable(scope, false))).toEqual([
      'ALL',
      'SELF_ONLY',
    ])
  })

  it('安装部门模块后部门族范围可达，缓存主体无需回源', () => {
    expect(DATA_SCOPES.filter((scope) => isDataScopeReachable(scope, true))).toEqual([
      ...DATA_SCOPES,
    ])
  })
})
