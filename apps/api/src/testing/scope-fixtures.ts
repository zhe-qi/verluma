import {
  evaluateGrantAuthority,
  evaluateTargetUserAuthority,
  prepareGrantActor,
  type DataScopePrincipal,
  type TargetUserAuthority,
  type GrantTarget,
} from '#shared/data-scope/plan'
import type { Permission, DataScopeType } from '@verluma/contract'

export interface ReadFixture {
  readonly id: string
  readonly isSuperAdmin: boolean
  readonly dataScope: DataScopeType
  readonly departmentId: string | null
  readonly visibleDepartmentIds: readonly string[]
}
export function readActor(input: ReadFixture): DataScopePrincipal {
  const boundId =
    input.dataScope === 'DEPT_ONLY'
      ? input.departmentId
      : input.dataScope === 'DEPT_AND_CHILDREN'
        ? (input.visibleDepartmentIds[0] ?? null)
        : null
  return {
    id: input.id,
    departmentId: input.departmentId,
    isSuperAdmin: input.isSuperAdmin,
    isDisabled: false,
    departmentIds: boundId ? [boundId] : [],
    roles: [
      {
        id: 'reader',
        code: 'reader',
        departmentId: boundId,
        subtreeDepartmentIds: input.visibleDepartmentIds,
        dataScope: input.dataScope,
        permissions: ['user:read'],
        customDepartmentIds: input.visibleDepartmentIds,
        scopeOverrides: [],
      },
    ],
  }
}

interface ManagerFixture {
  readonly id?: string
  readonly isSuperAdmin: boolean
  readonly dataScope: DataScopeType
  readonly permissions: readonly Permission[]
  readonly visibleDepartmentIds?: readonly string[]
  readonly subtreeDepartmentIds?: readonly string[]
}
type RoleFixture = Omit<GrantTarget, 'scopeOverrides'>

// 复用原有防越级矩阵。混合场景构造两份授权，只有真实子树来源才产生闭合性。
function manager(input: ManagerFixture) {
  const ids = input.visibleDepartmentIds ?? ['home']
  const tree = input.subtreeDepartmentIds ?? (input.visibleDepartmentIds ? [] : ids)
  const role = {
    id: 'manager',
    code: 'manager',
    dataScope: input.dataScope,
    permissions: input.permissions,
    customDepartmentIds: ids,
    scopeOverrides: [],
  }
  const actor = prepareGrantActor({
    id: input.id ?? 'manager',
    isSuperAdmin: input.isSuperAdmin,
    isDisabled: false,
    departmentId: ids[0] ?? null,
    departmentIds: ids,
    roles:
      input.dataScope === 'DEPT_AND_CHILDREN'
        ? [
            { ...role, departmentId: tree[0], subtreeDepartmentIds: tree },
            { ...role, id: 'flat', code: 'flat', dataScope: 'CUSTOM' },
          ]
        : [{ ...role, departmentId: input.dataScope === 'DEPT_ONLY' ? ids[0] : null }],
  })
  return { ...actor, departmentsInstalled: true }
}
export function checkGrant(input: ManagerFixture, target: RoleFixture) {
  return evaluateGrantAuthority(
    manager(input),
    { ...target, scopeOverrides: [] },
    input.permissions[0] ?? 'role:write',
  )
}
export function checkTarget(
  input: ManagerFixture,
  target: Omit<TargetUserAuthority, 'roles'> & { roles: readonly RoleFixture[] },
) {
  return evaluateTargetUserAuthority(
    manager(input),
    {
      ...target,
      roles: target.roles.map((role) => ({
        ...role,
        targetDepartmentId:
          role.dataScope === 'DEPT_ONLY' || role.dataScope === 'DEPT_AND_CHILDREN'
            ? target.departmentId === undefined
              ? (input.visibleDepartmentIds?.[0] ?? 'home')
              : target.departmentId
            : null,
        scopeOverrides: [],
      })),
    },
    input.permissions[0] ?? 'user:write',
  )
}
