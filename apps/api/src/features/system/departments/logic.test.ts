import { describe, expect, it } from 'vitest'

import { buildChildAncestors, evaluateDepartmentCreationScope } from './logic.ts'

describe('departments 纯函数核心', () => {
  it('buildChildAncestors 正确拼接顶级与多级部门物化路径', () => {
    expect(buildChildAncestors(null)).toBe('/')
    expect(buildChildAncestors({ id: 'root-1', ancestors: '/' })).toBe('/root-1')
    expect(buildChildAncestors({ id: 'child-2', ancestors: '/root-1' })).toBe('/root-1/child-2')
  })

  it('evaluateDepartmentCreationScope 严格区分顶级与下级部门的数据范围资格', () => {
    // 顶级部门：仅超管或 ALL 可建
    expect(
      evaluateDepartmentCreationScope({ isSuperAdmin: true, dataScope: 'SELF_ONLY' }, null),
    ).toEqual({ kind: 'allow_root' })
    expect(
      evaluateDepartmentCreationScope({ isSuperAdmin: false, dataScope: 'ALL' }, null),
    ).toEqual({ kind: 'allow_root' })
    expect(
      evaluateDepartmentCreationScope(
        { isSuperAdmin: false, dataScope: 'DEPT_AND_CHILDREN' },
        null,
      ),
    ).toEqual({ kind: 'deny', resource: '顶级组织部门' })

    // 下级部门：仅超管 / ALL / DEPT_AND_CHILDREN 可建
    const parent = { id: 'dept-parent' }
    expect(
      evaluateDepartmentCreationScope({ isSuperAdmin: true, dataScope: 'SELF_ONLY' }, parent),
    ).toEqual({ kind: 'allow_child', parentDepartmentId: 'dept-parent' })
    expect(
      evaluateDepartmentCreationScope({ isSuperAdmin: false, dataScope: 'ALL' }, parent),
    ).toEqual({ kind: 'allow_child', parentDepartmentId: 'dept-parent' })
    expect(
      evaluateDepartmentCreationScope(
        { isSuperAdmin: false, dataScope: 'DEPT_AND_CHILDREN', subtreeDepartmentIds: [parent.id] },
        parent,
      ),
    ).toEqual({ kind: 'allow_child', parentDepartmentId: 'dept-parent' })
    expect(
      evaluateDepartmentCreationScope({ isSuperAdmin: false, dataScope: 'DEPT_ONLY' }, parent),
    ).toEqual({ kind: 'deny', resource: '下级组织部门' })
    expect(
      evaluateDepartmentCreationScope({ isSuperAdmin: false, dataScope: 'SELF_ONLY' }, parent),
    ).toEqual({ kind: 'deny', resource: '下级组织部门' })
  })
})
