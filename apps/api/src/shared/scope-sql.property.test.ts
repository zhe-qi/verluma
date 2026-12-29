import { pgTable, uuid } from 'drizzle-orm/pg-core'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { checkGrant, checkTarget, readActor, type ReadFixture } from '#testing/scope-fixtures'
import { type DataScopeType } from '@verluma/contract/enums'
import { DEPARTMENT_PERMISSIONS } from '@verluma/contract/permissions'

import {
  DATA_SCOPE_RANK,
  type DataScopePlan,
  canAccessRow,
  resolveDataScope,
} from './scope-plan.ts'
import { toScopeSql } from './scope-sql.ts'

const DATA_SCOPES = [
  'ALL',
  'DEPT_AND_CHILDREN',
  'DEPT_ONLY',
  'SELF_ONLY',
] as const satisfies readonly DataScopeType[]

const permissionArb = fc.constantFrom(...DEPARTMENT_PERMISSIONS)
const permissionsArb = fc.array(permissionArb, { maxLength: 5 })

const principalArb = fc.record({
  id: fc.uuid(),
  isSuperAdmin: fc.boolean(),
  dataScope: fc.constantFrom(...DATA_SCOPES),
  departmentId: fc.oneof(fc.uuid(), fc.constant(null), fc.constant('')),
  visibleDepartmentIds: fc.array(fc.uuid(), { maxLength: 5 }),
})

const grantActorArb = fc.record({
  isSuperAdmin: fc.boolean(),
  dataScope: fc.constantFrom(...DATA_SCOPES),
  permissions: permissionsArb,
})

const grantTargetArb = fc.record({
  dataScope: fc.constantFrom(...DATA_SCOPES),
  permissions: permissionsArb,
})

const targetUserArb = fc.record({
  id: fc.uuid(),
  isSuperAdmin: fc.boolean(),
  roles: fc.array(
    fc.record({
      dataScope: fc.constantFrom(...DATA_SCOPES),
      permissions: permissionsArb,
    }),
    { maxLength: 4 },
  ),
})

const actorWithIdArb = fc.record({
  id: fc.uuid(),
  isSuperAdmin: fc.boolean(),
  dataScope: fc.constantFrom(...DATA_SCOPES),
  permissions: permissionsArb,
})

const sampleTable = pgTable('scope_property', {
  id: uuid('id').primaryKey(),
  departmentId: uuid('department_id'),
  ownerId: uuid('owner_id'),
})

function rank(scope: DataScopeType): number {
  return DATA_SCOPE_RANK[scope]
}

describe('scope-sql 数据权限纯函数（property-based）', () => {
  it('超管与 ALL 范围恒为 ALL，其余范围绝不退化为 ALL', async () => {
    await fc.assert(
      fc.property(principalArb, (principal) => {
        const expectedAll = principal.isSuperAdmin || principal.dataScope === 'ALL'
        expect(resolveDataScope(readActor(principal), 'user:read').kind === 'ALL').toBe(expectedAll)
      }),
    )
  })

  it('有有效授权才能命中本人归属行（列表与单行共享同一真理源）', async () => {
    await fc.assert(
      fc.property(principalArb, (principal) => {
        const authorized =
          principal.isSuperAdmin ||
          ((principal.dataScope !== 'DEPT_ONLY' || !!principal.departmentId) &&
            (principal.dataScope !== 'DEPT_AND_CHILDREN' ||
              principal.visibleDepartmentIds.length > 0))
        expect(canAccessRow(readActor(principal), 'user:read', { ownerId: principal.id })).toBe(
          authorized,
        )
      }),
    )
  })

  it('非 ALL 范围下，他人且无部门的行一律拒绝', async () => {
    await fc.assert(
      fc.property(principalArb, (principal) => {
        const decision = canAccessRow(readActor(principal), 'user:read', {
          ownerId: `${principal.id}:other`,
        })
        expect(decision).toBe(resolveDataScope(readActor(principal), 'user:read').kind === 'ALL')
      }),
    )
  })

  it('DEPT_AND_CHILDREN 恰放行可见部门集合内的非本人行', async () => {
    await fc.assert(
      fc.property(fc.uuid(), fc.array(fc.uuid(), { minLength: 1, maxLength: 5 }), (id, visible) => {
        const principal: ReadFixture = {
          id,
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN',
          departmentId: null,
          visibleDepartmentIds: visible,
        }
        const inside = visible[0]!
        expect(canAccessRow(readActor(principal), 'user:read', { departmentId: inside })).toBe(true)
        expect(
          canAccessRow(readActor(principal), 'user:read', { departmentId: '__outside_scope__' }),
        ).toBe(false)
      }),
    )
  })

  it('DEPT_ONLY 携带部门时恰放行本部门，缺适用部门时无授权', async () => {
    await fc.assert(
      fc.property(fc.uuid(), fc.uuid(), (id, departmentId) => {
        const withDepartment: ReadFixture = {
          id,
          isSuperAdmin: false,
          dataScope: 'DEPT_ONLY',
          departmentId,
          visibleDepartmentIds: [],
        }
        expect(canAccessRow(readActor(withDepartment), 'user:read', { departmentId })).toBe(true)
        expect(
          canAccessRow(readActor(withDepartment), 'user:read', {
            departmentId: `${departmentId}:other`,
          }),
        ).toBe(false)

        const withoutDepartment: ReadFixture = { ...withDepartment, departmentId: null }
        expect(canAccessRow(readActor(withoutDepartment), 'user:read', { departmentId })).toBe(
          false,
        )
        expect(canAccessRow(readActor(withoutDepartment), 'user:read', { ownerId: id })).toBe(false)
      }),
    )
  })

  it('SELF_ONLY 仅本人行可见', async () => {
    await fc.assert(
      fc.property(fc.uuid(), (id) => {
        const principal: ReadFixture = {
          id,
          isSuperAdmin: false,
          dataScope: 'SELF_ONLY',
          departmentId: null,
          visibleDepartmentIds: [],
        }
        expect(canAccessRow(readActor(principal), 'user:read', { ownerId: id })).toBe(true)
        expect(
          canAccessRow(readActor(principal), 'user:read', {
            ownerId: `${id}:other`,
            departmentId: 'dept',
          }),
        ).toBe(false)
      }),
    )
  })

  it('非 ALL 计划缺列时恒生成条件（fail-closed），ALL 恒不追加过滤', async () => {
    const planArb = fc.oneof(
      principalArb.map((principal) => resolveDataScope(readActor(principal), 'user:read')),
      fc.constant<DataScopePlan>({ kind: 'DEPT_SET', departmentIds: [], ownerId: 'owner-1' }),
    )

    await fc.assert(
      fc.property(planArb, (plan) => {
        expect(toScopeSql(plan, {}) === undefined).toBe(plan.kind === 'ALL')
        expect(toScopeSql(plan, { ownerIdCol: sampleTable.ownerId }) === undefined).toBe(
          plan.kind === 'ALL',
        )
        expect(toScopeSql(plan, { departmentIdCol: sampleTable.departmentId }) === undefined).toBe(
          plan.kind === 'ALL',
        )
      }),
    )
  })

  it('evaluateGrantAuthority：非超管授予时数据范围与权限点双向不可越界', async () => {
    await fc.assert(
      fc.property(grantActorArb, grantTargetArb, (actor, target) => {
        const owned = new Set<string>(actor.permissions)
        const scopeExceeded = rank(target.dataScope) > rank(actor.dataScope)
        const permissionExceeded = target.permissions.some((permission) => !owned.has(permission))
        const expectedAllowed =
          actor.isSuperAdmin || (owned.size > 0 && !scopeExceeded && !permissionExceeded)
        expect(checkGrant(actor, target).allowed).toBe(expectedAllowed)
      }),
    )
  })

  it('evaluateTargetUserAuthority：非超管禁止操作超管或角色范围/权限点越界的目标用户', async () => {
    const fixedDeptId = '0195b4e2-0000-7000-8000-000000000091'
    await fc.assert(
      fc.property(actorWithIdArb, targetUserArb, (rawActor, rawTarget) => {
        const actor = {
          ...rawActor,
          visibleDepartmentIds: [fixedDeptId],
          subtreeDepartmentIds: rawActor.dataScope === 'DEPT_AND_CHILDREN' ? [fixedDeptId] : [],
        }
        const target = {
          ...rawTarget,
          departmentId: fixedDeptId,
        }

        let highestScope: DataScopeType = 'SELF_ONLY'
        const targetPermissions = new Set<string>()
        for (const role of target.roles) {
          if (rank(role.dataScope) > rank(highestScope)) {
            highestScope = role.dataScope
          }
          for (const permission of role.permissions) {
            targetPermissions.add(permission)
          }
        }

        const owned = new Set<string>(actor.permissions)
        const scopeExceeded = rank(highestScope) > rank(actor.dataScope)
        const permissionExceeded = [...targetPermissions].some(
          (permission) => !owned.has(permission),
        )

        let expectedAllowed: boolean
        if (actor.isSuperAdmin || actor.id === target.id) {
          expectedAllowed = true
        } else if (target.isSuperAdmin) {
          expectedAllowed = false
        } else {
          expectedAllowed = owned.size > 0 && !scopeExceeded && !permissionExceeded
        }
        expect(checkTarget(actor, target).allowed).toBe(expectedAllowed)
      }),
    )
  })

  it('DEPT_AND_CHILDREN + CUSTOM 组合不变量：授予 DEPT_AND_CHILDREN 仅允许落在子树闭合集合内的目标部门', async () => {
    const deptPool = ['d-sub-0', 'd-sub-1', 'd-sub-2', 'd-custom-0', 'd-custom-1', 'd-outside']
    const mixedArb = fc.record({
      subtreeDepts: fc.uniqueArray(fc.constantFrom('d-sub-0', 'd-sub-1', 'd-sub-2'), {
        minLength: 1,
        maxLength: 3,
      }),
      customOnlyDepts: fc.uniqueArray(fc.constantFrom('d-custom-0', 'd-custom-1'), {
        minLength: 1,
        maxLength: 2,
      }),
      actorPerms: permissionsArb,
      targetScope: fc.constantFrom<DataScopeType>(
        'ALL',
        'DEPT_AND_CHILDREN',
        'CUSTOM',
        'DEPT_ONLY',
        'SELF_ONLY',
      ),
      targetPerms: permissionsArb,
      targetDepartmentId: fc.oneof(fc.constantFrom(...deptPool), fc.constant(null)),
      customTargetDepts: fc.uniqueArray(fc.constantFrom(...deptPool), {
        minLength: 0,
        maxLength: 3,
      }),
    })

    await fc.assert(
      fc.property(mixedArb, (input) => {
        const visibleDepts = [...input.subtreeDepts, ...input.customOnlyDepts]
        const actor = {
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN' as const,
          permissions: input.actorPerms,
          visibleDepartmentIds: visibleDepts,
          subtreeDepartmentIds: input.subtreeDepts,
        }
        const decision = checkGrant(actor, {
          dataScope: input.targetScope,
          permissions: input.targetPerms,
          customDepartmentIds: input.targetScope === 'CUSTOM' ? input.customTargetDepts : undefined,
          targetDepartmentId: input.targetDepartmentId,
        })

        const owned = new Set<string>(input.actorPerms)
        const permsOk = input.targetPerms.every((perm) => owned.has(perm))
        const subtreeSet = new Set<string>(input.subtreeDepts)
        const visibleSet = new Set<string>(visibleDepts)

        let scopeOk = false
        if (input.targetScope === 'ALL') {
          scopeOk = false
        } else if (input.targetScope === 'DEPT_AND_CHILDREN') {
          scopeOk = input.targetDepartmentId !== null && subtreeSet.has(input.targetDepartmentId)
        } else if (input.targetScope === 'CUSTOM') {
          scopeOk =
            input.targetDepartmentId === null &&
            input.customTargetDepts.length > 0 &&
            input.customTargetDepts.every((deptId) => visibleSet.has(deptId))
        } else if (input.targetScope === 'DEPT_ONLY') {
          scopeOk = input.targetDepartmentId !== null && visibleSet.has(input.targetDepartmentId)
        } else {
          scopeOk = true
        }

        expect(decision.allowed).toBe(owned.size > 0 && scopeOk && permsOk)
      }),
    )
  })

  it('DEPT_AND_CHILDREN + CUSTOM 双向防越级不变量：目标用户持有 DEPT_AND_CHILDREN 且不在操作者子树内时恒拒绝', async () => {
    const deptPool = ['d-sub-0', 'd-sub-1', 'd-custom-0', 'd-custom-1', 'd-outside']
    const scenarioArb = fc.record({
      subtreeDepts: fc.uniqueArray(fc.constantFrom('d-sub-0', 'd-sub-1'), {
        minLength: 1,
        maxLength: 2,
      }),
      customOnlyDepts: fc.uniqueArray(fc.constantFrom('d-custom-0', 'd-custom-1'), {
        minLength: 1,
        maxLength: 2,
      }),
      actorPerms: permissionsArb,
      targetDepartmentId: fc.oneof(fc.constantFrom(...deptPool), fc.constant(null)),
      targetRolePerms: permissionsArb,
      extraCustomDepts: fc.uniqueArray(fc.constantFrom(...deptPool), {
        minLength: 1,
        maxLength: 2,
      }),
      withExtraCustomRole: fc.boolean(),
    })

    await fc.assert(
      fc.property(scenarioArb, (input) => {
        const visibleDepts = [...input.subtreeDepts, ...input.customOnlyDepts]
        const actor = {
          id: 'actor-mixed',
          isSuperAdmin: false,
          dataScope: 'DEPT_AND_CHILDREN' as const,
          permissions: input.actorPerms,
          visibleDepartmentIds: visibleDepts,
          subtreeDepartmentIds: input.subtreeDepts,
        }
        const targetRoles = [
          { dataScope: 'DEPT_AND_CHILDREN' as const, permissions: input.targetRolePerms },
          ...(input.withExtraCustomRole
            ? [
                {
                  dataScope: 'CUSTOM' as const,
                  permissions: [],
                  customDepartmentIds: input.extraCustomDepts,
                },
              ]
            : []),
        ]

        const decision = checkTarget(actor, {
          id: 'target-other',
          isSuperAdmin: false,
          departmentId: input.targetDepartmentId,
          roles: targetRoles,
        })

        const owned = new Set<string>(input.actorPerms)
        const permsOk = input.targetRolePerms.every((perm) => owned.has(perm))
        const subtreeSet = new Set<string>(input.subtreeDepts)
        const visibleSet = new Set<string>(visibleDepts)
        const inSubtree =
          input.targetDepartmentId !== null && subtreeSet.has(input.targetDepartmentId)
        const customOk =
          !input.withExtraCustomRole ||
          input.extraCustomDepts.every((deptId) => visibleSet.has(deptId))

        expect(decision.allowed).toBe(owned.size > 0 && inSubtree && customOk && permsOk)
      }),
    )
  })
})
