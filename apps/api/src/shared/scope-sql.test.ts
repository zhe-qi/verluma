import { PgDialect, pgTable, uuid } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { hasDepartmentScope } from '#testing/module-availability'
import { checkGrant, checkTarget, readActor, type ReadFixture } from '#testing/scope-fixtures'

import { canAccessRow, resolveDataScope } from './scope-plan.ts'
import { toScopeSql } from './scope-sql.ts'

const MEMBER_ID = '0195b4e2-0000-7000-8000-000000000202'
const ENGINEERING_DEPT_ID = '0195b4e2-0000-7000-8000-000000000002'
const CHILD_DEPT_ID = '0195b4e2-0000-7000-8000-000000000003'
const OPS_DEPT_ID = '0195b4e2-0000-7000-8000-000000000004'

function principal(overrides: Partial<ReadFixture> = {}): ReadFixture {
  return {
    id: MEMBER_ID,
    isSuperAdmin: false,
    dataScope: 'SELF_ONLY',
    departmentId: ENGINEERING_DEPT_ID,
    visibleDepartmentIds: [],
    ...overrides,
  }
}

describe('resolveDataScope 纯函数核心', () => {
  it('超管与 ALL 范围不追加任何行级过滤', () => {
    expect(
      resolveDataScope(
        readActor(principal({ isSuperAdmin: true, dataScope: 'SELF_ONLY' })),
        'user:read',
      ),
    ).toEqual({
      kind: 'ALL',
    })
    expect(resolveDataScope(readActor(principal({ dataScope: 'ALL' })), 'user:read')).toEqual({
      kind: 'ALL',
    })
  })

  it('DEPT_AND_CHILDREN 产出部门集合计划并快照可见部门列表', () => {
    const visibleDepartmentIds = [ENGINEERING_DEPT_ID, '0195b4e2-0000-7000-8000-000000000003']

    expect(
      resolveDataScope(
        readActor(principal({ dataScope: 'DEPT_AND_CHILDREN', visibleDepartmentIds })),
        'user:read',
      ),
    ).toEqual({ kind: 'DEPT_SET', departmentIds: visibleDepartmentIds, ownerId: MEMBER_ID })
  })

  it('DEPT_ONLY 使用明确授权，缺少适用部门时不生效', () => {
    expect(resolveDataScope(readActor(principal({ dataScope: 'DEPT_ONLY' })), 'user:read')).toEqual(
      {
        kind: 'DEPT',
        departmentId: ENGINEERING_DEPT_ID,
        ownerId: MEMBER_ID,
      },
    )
    expect(
      resolveDataScope(
        readActor(principal({ dataScope: 'DEPT_ONLY', departmentId: null })),
        'user:read',
      ),
    ).toEqual({ kind: 'NONE' })
  })

  it('SELF_ONLY 统一落到仅本人分支', () => {
    expect(resolveDataScope(readActor(principal({ dataScope: 'SELF_ONLY' })), 'user:read')).toEqual(
      {
        kind: 'SELF',
        ownerId: MEMBER_ID,
      },
    )
  })
})

describe('canAccessRow 单行可见性判定（行级唯一执行点）', () => {
  it('超管与 ALL 范围放行任意行', () => {
    expect(canAccessRow(readActor(principal({ isSuperAdmin: true })), 'user:read', {})).toBe(true)
    expect(
      canAccessRow(readActor(principal({ dataScope: 'ALL' })), 'user:read', {
        ownerId: 'user-other',
        departmentId: OPS_DEPT_ID,
      }),
    ).toBe(true)
  })

  it('SELF_ONLY 仅放行本人归属行，无归属一律拒绝', () => {
    expect(canAccessRow(readActor(principal()), 'user:read', { ownerId: MEMBER_ID })).toBe(true)
    expect(
      canAccessRow(readActor(principal()), 'user:read', {
        ownerId: 'user-other',
        departmentId: ENGINEERING_DEPT_ID,
      }),
    ).toBe(false)
    expect(canAccessRow(readActor(principal()), 'user:read', {})).toBe(false)
  })

  it('DEPT_AND_CHILDREN 放行可见部门树内的行，越界部门拒绝', () => {
    const manager = principal({
      dataScope: 'DEPT_AND_CHILDREN',
      visibleDepartmentIds: [ENGINEERING_DEPT_ID, CHILD_DEPT_ID],
    })

    expect(canAccessRow(readActor(manager), 'user:read', { departmentId: CHILD_DEPT_ID })).toBe(
      true,
    )
    expect(
      canAccessRow(readActor(manager), 'user:read', {
        ownerId: 'user-other',
        departmentId: OPS_DEPT_ID,
      }),
    ).toBe(false)
  })

  it('DEPT_ONLY 仅放行本部门行，缺归属部门时拒绝', () => {
    const lead = principal({ dataScope: 'DEPT_ONLY' })

    expect(canAccessRow(readActor(lead), 'user:read', { departmentId: ENGINEERING_DEPT_ID })).toBe(
      true,
    )
    expect(canAccessRow(readActor(lead), 'user:read', { departmentId: OPS_DEPT_ID })).toBe(false)
    expect(canAccessRow(readActor(lead), 'user:read', { departmentId: null })).toBe(false)
  })
})

describe('toScopeSql 与 canAccessRow 语义对齐', () => {
  const sampleTable = pgTable('sample_scope', {
    id: uuid('id').primaryKey(),
    departmentId: uuid('department_id'),
    ownerId: uuid('owner_id'),
  })

  it('历史部门计划按当前安装结果投影，裁剪部门后只按本人过滤', () => {
    const deptSql = toScopeSql(
      { kind: 'DEPT', departmentId: ENGINEERING_DEPT_ID, ownerId: MEMBER_ID },
      { departmentIdCol: sampleTable.departmentId, ownerIdCol: sampleTable.ownerId },
    )
    const deptSetSql = toScopeSql(
      {
        kind: 'DEPT_SET',
        departmentIds: [ENGINEERING_DEPT_ID, CHILD_DEPT_ID],
        ownerId: MEMBER_ID,
      },
      { departmentIdCol: sampleTable.departmentId, ownerIdCol: sampleTable.ownerId },
    )

    expect(deptSql).toBeDefined()
    expect(deptSetSql).toBeDefined()
    const dialect = new PgDialect()
    const deptQuery = dialect.sqlToQuery(deptSql!)
    const deptSetQuery = dialect.sqlToQuery(deptSetSql!)
    for (const query of [deptQuery, deptSetQuery]) {
      expect(query.sql.includes('department_id')).toBe(hasDepartmentScope)
      expect(query.sql.includes(' or ')).toBe(hasDepartmentScope)
    }
    expect(deptQuery.params).toEqual(
      hasDepartmentScope ? [ENGINEERING_DEPT_ID, MEMBER_ID] : [MEMBER_ID],
    )
    expect(deptSetQuery.params).toEqual(
      hasDepartmentScope ? [ENGINEERING_DEPT_ID, CHILD_DEPT_ID, MEMBER_ID] : [MEMBER_ID],
    )
  })
})

describe('evaluateGrantAuthority 防提权纯函数', () => {
  it('超管可授予任意数据范围与权限点', () => {
    expect(
      checkGrant(
        { isSuperAdmin: true, dataScope: 'SELF_ONLY', permissions: [] },
        { dataScope: 'ALL', permissions: ['user:write', 'role:write'] },
      ),
    ).toEqual({ allowed: true })
  })

  it('非超管授予自身权限子集且数据范围不越界时放行', () => {
    expect(
      checkGrant(
        {
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read', 'user:write'],
        },
        { dataScope: 'DEPT_ONLY', permissions: ['user:read'] },
      ),
    ).toEqual({ allowed: true })
  })

  it('非超管授予超出自身数据范围的角色时拒绝', () => {
    const res = checkGrant(
      { isSuperAdmin: false, dataScope: 'DEPT_ONLY', permissions: ['role:write'] },
      { dataScope: 'ALL', permissions: ['role:write'] },
    )
    expect(res.allowed).toBe(false)
  })

  it('非超管授予自身未持有的权限点时拒绝', () => {
    const res = checkGrant(
      { isSuperAdmin: false, dataScope: 'ALL', permissions: ['user:write'] },
      { dataScope: 'SELF_ONLY', permissions: ['user:write', 'role:write'] },
    )
    expect(res.allowed).toBe(false)
  })
})

describe('evaluateTargetUserAuthority 双向防越级纯函数', () => {
  it('超管与操作自身始终放行', () => {
    expect(
      checkTarget(
        { id: 'super-1', isSuperAdmin: true, dataScope: 'SELF_ONLY', permissions: [] },
        {
          id: 'super-2',
          isSuperAdmin: true,
          roles: [{ dataScope: 'ALL', permissions: ['role:write'] }],
        },
      ),
    ).toEqual({ allowed: true })

    expect(
      checkTarget(
        { id: MEMBER_ID, isSuperAdmin: false, dataScope: 'DEPT_ONLY', permissions: ['user:write'] },
        {
          id: MEMBER_ID,
          isSuperAdmin: false,
          roles: [{ dataScope: 'ALL', permissions: ['role:write'] }],
        },
      ),
    ).toEqual({ allowed: true })
  })

  it('非超管禁止操作超级管理员', () => {
    const res = checkTarget(
      { id: MEMBER_ID, isSuperAdmin: false, dataScope: 'ALL', permissions: ['user:write'] },
      { id: 'super-1', isSuperAdmin: true, roles: [] },
    )
    expect(res.allowed).toBe(false)
  })

  it('非超管禁止操作数据范围或权限点高于自身的目标用户', () => {
    const higherScope = checkTarget(
      {
        id: MEMBER_ID,
        isSuperAdmin: false,
        dataScope: 'DEPT_ONLY',
        permissions: ['user:read', 'user:write'],
      },
      {
        id: 'user-senior',
        isSuperAdmin: false,
        roles: [{ dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] }],
      },
    )
    expect(higherScope.allowed).toBe(false)

    const higherPerm = checkTarget(
      {
        id: MEMBER_ID,
        isSuperAdmin: false,
        dataScope: 'ALL',
        permissions: ['user:read', 'user:write'],
      },
      {
        id: 'user-auditor',
        isSuperAdmin: false,
        roles: [
          { dataScope: 'SELF_ONLY', permissions: ['user:read'] },
          { dataScope: 'DEPT_ONLY', permissions: ['audit:read'] },
        ],
      },
    )
    expect(higherPerm.allowed).toBe(false)
  })

  it('非超管操作无角色或权限与数据范围均为自身子集的目标用户时放行', () => {
    expect(
      checkTarget(
        {
          id: MEMBER_ID,
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read', 'user:write'],
        },
        { id: 'user-empty', isSuperAdmin: false, roles: [] },
      ),
    ).toEqual({ allowed: true })

    expect(
      checkTarget(
        {
          id: MEMBER_ID,
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read', 'user:write'],
        },
        {
          id: 'user-junior',
          isSuperAdmin: false,
          roles: [{ dataScope: 'DEPT_ONLY', permissions: ['user:read'] }],
        },
      ),
    ).toEqual({ allowed: true })
  })
})

describe('CUSTOM 自定义部门数据范围', () => {
  const CUSTOM_DEPT_A = '0195b4e2-0000-7000-8000-000000000010'
  const CUSTOM_DEPT_B = '0195b4e2-0000-7000-8000-000000000011'
  const OUT_OF_SCOPE_DEPT = '0195b4e2-0000-7000-8000-000000000012'

  it('CUSTOM 解析为 DEPT_SET 并保留自助可见部门与本人行', () => {
    expect(
      resolveDataScope(
        readActor(
          principal({
            dataScope: 'CUSTOM',
            visibleDepartmentIds: [CUSTOM_DEPT_A, CUSTOM_DEPT_B],
          }),
        ),
        'user:read',
      ),
    ).toEqual({
      kind: 'DEPT_SET',
      departmentIds: [CUSTOM_DEPT_A, CUSTOM_DEPT_B],
      ownerId: MEMBER_ID,
    })
    expect(
      canAccessRow(
        readActor(principal({ dataScope: 'CUSTOM', visibleDepartmentIds: [CUSTOM_DEPT_A] })),
        'user:read',
        {
          departmentId: CUSTOM_DEPT_A,
        },
      ),
    ).toBe(true)
    expect(
      canAccessRow(
        readActor(principal({ dataScope: 'CUSTOM', visibleDepartmentIds: [CUSTOM_DEPT_A] })),
        'user:read',
        {
          departmentId: OUT_OF_SCOPE_DEPT,
        },
      ),
    ).toBe(false)
  })

  it('自定义部门必须在操作者可见范围内，否则拒绝授予', () => {
    const authorized = checkGrant(
      {
        isSuperAdmin: false,
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['role:write'],
        visibleDepartmentIds: [CUSTOM_DEPT_A, CUSTOM_DEPT_B],
      },
      {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [CUSTOM_DEPT_A],
      },
    )
    expect(authorized).toEqual({ allowed: true })

    const denied = checkGrant(
      {
        isSuperAdmin: false,
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['role:write'],
        visibleDepartmentIds: [CUSTOM_DEPT_A],
      },
      {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [OUT_OF_SCOPE_DEPT],
      },
    )
    expect(denied).toEqual({
      allowed: false,
      reason: expect.stringContaining('自定义部门'),
    })
  })

  it('SELF_ONLY 与 DEPT_ONLY 不能越级授予 CUSTOM', () => {
    expect(
      checkGrant(
        {
          isSuperAdmin: false,
          dataScope: 'SELF_ONLY',
          permissions: ['role:write'],
        },
        {
          dataScope: 'CUSTOM',
          permissions: ['role:write'],
          customDepartmentIds: [CUSTOM_DEPT_A],
        },
      ).allowed,
    ).toBe(false)

    expect(
      checkGrant(
        {
          isSuperAdmin: false,
          dataScope: 'DEPT_ONLY',
          permissions: ['role:write'],
          visibleDepartmentIds: [CUSTOM_DEPT_A],
        },
        {
          dataScope: 'CUSTOM',
          permissions: ['role:write'],
          customDepartmentIds: [CUSTOM_DEPT_A],
        },
      ).allowed,
    ).toBe(false)
  })

  it('CUSTOM 操作者不得授予 ALL / DEPT_AND_CHILDREN，但可授予 DEPT_ONLY / SELF_ONLY', () => {
    const actor = {
      isSuperAdmin: false,
      dataScope: 'CUSTOM' as const,
      permissions: ['role:write' as const],
      visibleDepartmentIds: [CUSTOM_DEPT_A],
    }

    expect(checkGrant(actor, { dataScope: 'ALL', permissions: ['role:write'] }).allowed).toBe(false)
    expect(
      checkGrant(actor, {
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['role:write'],
      }).allowed,
    ).toBe(false)
    expect(checkGrant(actor, { dataScope: 'DEPT_ONLY', permissions: ['role:write'] }).allowed).toBe(
      true,
    )
    expect(checkGrant(actor, { dataScope: 'SELF_ONLY', permissions: ['role:write'] }).allowed).toBe(
      true,
    )
  })
})

describe('CUSTOM 授予 fail-closed 边界', () => {
  const IN_SCOPE_DEPT = '0195b4e2-0000-7000-8000-000000000021'
  const OUT_OF_SCOPE_DEPT = '0195b4e2-0000-7000-8000-000000000022'
  const MISSING_CUSTOM_REASON = '授予自定义数据范围角色时必须明确其自定义部门范围'
  const OUT_OF_SCOPE_REASON = '禁止授予超出当前账号可见范围的自定义部门'

  const deptAndChildrenActor = {
    isSuperAdmin: false,
    dataScope: 'DEPT_AND_CHILDREN' as const,
    permissions: ['role:write' as const],
    visibleDepartmentIds: [IN_SCOPE_DEPT],
  }

  it('DEPT_AND_CHILDREN 操作者授予 CUSTOM 缺失或空自定义部门时 fail-closed', () => {
    expect(
      checkGrant(deptAndChildrenActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
      }),
    ).toEqual({ allowed: false, reason: MISSING_CUSTOM_REASON })
    expect(
      checkGrant(deptAndChildrenActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [],
      }),
    ).toEqual({ allowed: false, reason: MISSING_CUSTOM_REASON })
  })

  it('DEPT_AND_CHILDREN 操作者授予 CUSTOM 时部门越界拒绝、在范围内放行', () => {
    expect(
      checkGrant(deptAndChildrenActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [IN_SCOPE_DEPT, OUT_OF_SCOPE_DEPT],
      }),
    ).toEqual({ allowed: false, reason: OUT_OF_SCOPE_REASON })
    expect(
      checkGrant(deptAndChildrenActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [IN_SCOPE_DEPT],
      }),
    ).toEqual({ allowed: true })
  })

  it('CUSTOM 操作者授予 CUSTOM 同样必须显式且不越界', () => {
    const customActor = {
      isSuperAdmin: false,
      dataScope: 'CUSTOM' as const,
      permissions: ['role:write' as const],
      visibleDepartmentIds: [IN_SCOPE_DEPT],
    }

    expect(
      checkGrant(customActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
      }),
    ).toEqual({ allowed: false, reason: MISSING_CUSTOM_REASON })
    expect(
      checkGrant(customActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [OUT_OF_SCOPE_DEPT],
      }),
    ).toEqual({ allowed: false, reason: OUT_OF_SCOPE_REASON })
    expect(
      checkGrant(customActor, {
        dataScope: 'CUSTOM',
        permissions: ['role:write'],
        customDepartmentIds: [IN_SCOPE_DEPT],
      }),
    ).toEqual({ allowed: true })
  })

  it('ALL 操作者不受 CUSTOM 部门显式声明约束（仅校验权限子集）', () => {
    expect(
      checkGrant(
        {
          isSuperAdmin: false,
          dataScope: 'ALL',
          permissions: ['role:write'],
          visibleDepartmentIds: [],
        },
        { dataScope: 'CUSTOM', permissions: ['role:write'] },
      ),
    ).toEqual({ allowed: true })
  })

  it('SELF_ONLY 操作者授予 CUSTOM 一律拒绝', () => {
    expect(
      checkGrant(
        {
          isSuperAdmin: false,
          dataScope: 'SELF_ONLY',
          permissions: ['role:write'],
          visibleDepartmentIds: [IN_SCOPE_DEPT],
        },
        {
          dataScope: 'CUSTOM',
          permissions: ['role:write'],
          customDepartmentIds: [IN_SCOPE_DEPT],
        },
      ).allowed,
    ).toBe(false)
  })
})

describe('目标用户 CUSTOM 角色 fail-closed 边界', () => {
  const IN_SCOPE_DEPT = '0195b4e2-0000-7000-8000-000000000031'
  const OUT_OF_SCOPE_DEPT = '0195b4e2-0000-7000-8000-000000000032'
  const TARGET_ID = '0195b4e2-0000-7000-8000-000000000033'
  const TARGET_REASON = '禁止操作持有超出当前账号可见范围自定义部门角色的目标用户'

  const deptAndChildrenActor = {
    id: MEMBER_ID,
    isSuperAdmin: false,
    dataScope: 'DEPT_AND_CHILDREN' as const,
    permissions: ['user:read', 'user:write'] as const,
    visibleDepartmentIds: [IN_SCOPE_DEPT],
  }

  it('目标 CUSTOM 角色缺失或空自定义部门时 fail-closed', () => {
    expect(
      checkTarget(deptAndChildrenActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        roles: [{ dataScope: 'CUSTOM', permissions: ['user:read'] }],
      }),
    ).toEqual({ allowed: false, reason: TARGET_REASON })
    expect(
      checkTarget(deptAndChildrenActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        roles: [{ dataScope: 'CUSTOM', permissions: ['user:read'], customDepartmentIds: [] }],
      }),
    ).toEqual({ allowed: false, reason: TARGET_REASON })
  })

  it('目标 CUSTOM 角色部门越界拒绝、在可见范围内放行', () => {
    expect(
      checkTarget(deptAndChildrenActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        roles: [
          {
            dataScope: 'CUSTOM',
            permissions: ['user:read'],
            customDepartmentIds: [IN_SCOPE_DEPT, OUT_OF_SCOPE_DEPT],
          },
        ],
      }),
    ).toEqual({ allowed: false, reason: TARGET_REASON })
    expect(
      checkTarget(deptAndChildrenActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        roles: [
          {
            dataScope: 'CUSTOM',
            permissions: ['user:read'],
            customDepartmentIds: [IN_SCOPE_DEPT],
          },
        ],
      }),
    ).toEqual({ allowed: true })
  })

  it('ALL 操作者不受目标 CUSTOM 部门可见范围约束', () => {
    expect(
      checkTarget(
        {
          id: MEMBER_ID,
          isSuperAdmin: false,
          dataScope: 'ALL',
          permissions: ['user:read'],
          visibleDepartmentIds: [],
        },
        {
          id: TARGET_ID,
          isSuperAdmin: false,
          roles: [
            {
              dataScope: 'CUSTOM',
              permissions: ['user:read'],
              customDepartmentIds: [OUT_OF_SCOPE_DEPT],
            },
          ],
        },
      ),
    ).toEqual({ allowed: true })
  })

  it('非 CUSTOM 目标角色不受该 fail-closed 分支影响', () => {
    expect(
      checkTarget(deptAndChildrenActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        roles: [{ dataScope: 'DEPT_ONLY', permissions: ['user:read'] }],
      }),
    ).toEqual({ allowed: true })
  })
})

describe('DEPT_AND_CHILDREN + CUSTOM 组合防提权与双向防越级边界', () => {
  const DEPT_A = '0195b4e2-0000-7000-8000-000000000041'
  const DEPT_A1 = '0195b4e2-0000-7000-8000-000000000042'
  const DEPT_X = '0195b4e2-0000-7000-8000-000000000043'
  const DEPT_X1 = '0195b4e2-0000-7000-8000-000000000044'
  const DEPT_LEAF_X = '0195b4e2-0000-7000-8000-000000000045'
  const TARGET_ID = '0195b4e2-0000-7000-8000-000000000049'

  const mixedActor = {
    id: MEMBER_ID,
    isSuperAdmin: false,
    dataScope: 'DEPT_AND_CHILDREN' as const,
    permissions: ['user:read', 'user:write'] as const,
    visibleDepartmentIds: [DEPT_A, DEPT_A1, DEPT_X, DEPT_LEAF_X],
    subtreeDepartmentIds: [DEPT_A, DEPT_A1],
  }

  it('授予 DEPT_AND_CHILDREN 给仅经由 CUSTOM 可见的部门用户一律拒绝（含无子部门叶节点），子树内用户放行', () => {
    // 目标用户在操作者子树内（DEPT_A / DEPT_A1）：放行
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_A,
      }),
    ).toEqual({ allowed: true })
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_A1,
      }),
    ).toEqual({ allowed: true })

    // 目标用户仅在 CUSTOM 扁平部门（DEPT_X 有子部门 DEPT_X1；DEPT_LEAF_X 暂无子部门防未来膨胀）：均拒绝
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_X,
      }).allowed,
    ).toBe(false)
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_LEAF_X,
      }).allowed,
    ).toBe(false)
    // 无归属部门或操作者缺失子树闭合集合：fail-closed 拒绝
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_AND_CHILDREN',
        permissions: ['user:read'],
        targetDepartmentId: null,
      }).allowed,
    ).toBe(false)
    expect(
      checkGrant(
        {
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read'],
          visibleDepartmentIds: [DEPT_A, DEPT_X],
        },
        {
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read'],
          targetDepartmentId: DEPT_A,
        },
      ).allowed,
    ).toBe(false)
    // 显式空子树闭合集合时，即使维护独立角色定义（未指定目标用户）也 fail-closed 拒绝
    expect(
      checkGrant(
        { ...mixedActor, subtreeDepartmentIds: [] },
        { dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] },
      ).allowed,
    ).toBe(false)
    // 显式空可见部门集合时，即使维护独立 DEPT_ONLY 角色定义也 fail-closed 拒绝
    expect(
      checkGrant(
        { ...mixedActor, dataScope: 'DEPT_ONLY', visibleDepartmentIds: [] },
        { dataScope: 'DEPT_ONLY', permissions: ['user:read'] },
      ).allowed,
    ).toBe(false)
  })

  it('可转授可见部门的 DEPT_ONLY / SELF_ONLY，CUSTOM 必须作为独立授权', () => {
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_ONLY',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_X,
      }),
    ).toEqual({ allowed: true })
    expect(
      checkGrant(mixedActor, {
        dataScope: 'DEPT_ONLY',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_X1,
      }).allowed,
    ).toBe(false)
    expect(
      checkGrant(mixedActor, {
        dataScope: 'SELF_ONLY',
        permissions: ['user:read'],
        targetDepartmentId: DEPT_X,
      }),
    ).toEqual({ allowed: true })
    expect(
      checkGrant(mixedActor, {
        dataScope: 'CUSTOM',
        permissions: ['user:read'],
        customDepartmentIds: [DEPT_X],
        targetDepartmentId: DEPT_X,
      }).allowed,
    ).toBe(false)
    expect(
      checkGrant(mixedActor, {
        dataScope: 'CUSTOM',
        permissions: ['user:read'],
        customDepartmentIds: [DEPT_X],
        targetDepartmentId: null,
      }),
    ).toEqual({ allowed: true })
    expect(
      checkGrant(mixedActor, {
        dataScope: 'CUSTOM',
        permissions: ['user:read'],
        customDepartmentIds: [DEPT_X, DEPT_X1],
        targetDepartmentId: DEPT_X,
      }).allowed,
    ).toBe(false)
  })

  it('管理持有 DEPT_AND_CHILDREN 的目标用户时，目标部门必须落在操作者子树闭合集合内', () => {
    // 目标在 DEPT_X（有子部门 DEPT_X1）持有 DEPT_AND_CHILDREN：拒绝横向越级
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: DEPT_X,
        roles: [{ dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] }],
      }).allowed,
    ).toBe(false)

    // 即使目标在无子部门的 CUSTOM 叶节点 DEPT_LEAF_X（或操作者恰好把 DEPT_X1 也放进了 CUSTOM），仍拒绝防横向越级与未来膨胀
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: DEPT_LEAF_X,
        roles: [{ dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] }],
      }).allowed,
    ).toBe(false)
    expect(
      checkTarget(
        {
          ...mixedActor,
          visibleDepartmentIds: [DEPT_A, DEPT_A1, DEPT_X, DEPT_X1],
        },
        {
          id: TARGET_ID,
          isSuperAdmin: false,
          departmentId: DEPT_X,
          roles: [{ dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] }],
        },
      ).allowed,
    ).toBe(false)

    // 目标缺归属部门或操作者缺子树闭合集合：fail-closed 拒绝
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: null,
        roles: [{ dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] }],
      }).allowed,
    ).toBe(false)
    expect(
      checkTarget(
        {
          id: MEMBER_ID,
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: ['user:read'],
          visibleDepartmentIds: [DEPT_A, DEPT_A1],
        },
        {
          id: TARGET_ID,
          isSuperAdmin: false,
          departmentId: DEPT_A1,
          roles: [{ dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] }],
        },
      ).allowed,
    ).toBe(false)

    // 目标在操作者子树内（DEPT_A1）且角色与权限均为子集：放行
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: DEPT_A1,
        roles: [
          { dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] },
          { dataScope: 'CUSTOM', permissions: ['user:read'], customDepartmentIds: [DEPT_X] },
        ],
      }),
    ).toEqual({ allowed: true })

    // 目标虽在子树内但附加越界 CUSTOM 部门或可见部门越界：拒绝
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: DEPT_A1,
        roles: [
          { dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] },
          { dataScope: 'CUSTOM', permissions: ['user:read'], customDepartmentIds: [DEPT_X1] },
        ],
      }).allowed,
    ).toBe(false)
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: DEPT_A1,
        roles: [
          { dataScope: 'DEPT_AND_CHILDREN', permissions: ['user:read'] },
          {
            dataScope: 'CUSTOM',
            permissions: ['user:write'],
            customDepartmentIds: [DEPT_A1, DEPT_X1],
          },
        ],
      }).allowed,
    ).toBe(false)

    // 目标在 DEPT_X 但仅持有 DEPT_ONLY / SELF_ONLY / 范围内 CUSTOM：放行
    expect(
      checkTarget(mixedActor, {
        id: TARGET_ID,
        isSuperAdmin: false,
        departmentId: DEPT_X,
        roles: [
          { dataScope: 'DEPT_ONLY', permissions: ['user:read'] },
          { dataScope: 'CUSTOM', permissions: ['user:read'], customDepartmentIds: [DEPT_X] },
        ],
      }),
    ).toEqual({ allowed: true })
  })
})
