import type { Permission } from '@verluma/authz/actions'
import type { DataScopeType } from '@verluma/contract/enums'
import { isDepartmentRoleAllowed, requiresDepartment } from '@verluma/contract/permissions'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import type { AuthenticatedUser } from '../request-context.ts'

export { isDepartmentRoleAllowed, requiresDepartment }

export const DATA_SCOPE_RANK: Readonly<Record<DataScopeType, number>> = {
  SELF_ONLY: 1,
  DEPT_ONLY: 2,
  CUSTOM: 3,
  DEPT_AND_CHILDREN: 4,
  ALL: 5,
}

export type DataScopePrincipal = Pick<
  AuthenticatedUser,
  'id' | 'isSuperAdmin' | 'isDisabled' | 'departmentId' | 'departmentIds' | 'roles'
>
export type ScopeActions = Permission | readonly Permission[]
export type DataScopePlan =
  | { readonly kind: 'NONE' }
  | { readonly kind: 'ALL' }
  | {
      readonly kind: 'DEPT_SET'
      readonly departmentIds: readonly string[]
      readonly ownerId: string
    }
  | { readonly kind: 'DEPT'; readonly departmentId: string; readonly ownerId: string }
  | { readonly kind: 'SELF'; readonly ownerId: string }

export interface RowScopeTarget {
  readonly ownerId?: string | null
  readonly departmentId?: string | null
  readonly departmentIds?: readonly string[]
}

type Role = DataScopePrincipal['roles'][number]
export interface GrantTarget {
  readonly dataScope: DataScopeType
  readonly permissions: readonly Permission[]
  readonly scopeOverrides: Role['scopeOverrides']
  readonly customDepartmentIds?: readonly string[]
  /** 维护独立角色定义时省略，分配或检查成员时传授权适用部门，全局授权传 null。 */
  readonly targetDepartmentId?: string | null
}

function effectiveGrant(role: GrantTarget, action: Permission) {
  return role.scopeOverrides.find((entry) => entry.permission === action) ?? role
}

function validBinding(principal: Pick<DataScopePrincipal, 'departmentIds'>, role: Role) {
  if (!role.departmentId) {
    return (role.source === undefined || role.source === 'manual') && !requiresDepartment(role)
  }
  return !!principal.departmentIds?.includes(role.departmentId) && isDepartmentRoleAllowed(role)
}

function departmentsFor(
  role: Role,
  grant: Pick<GrantTarget, 'dataScope' | 'customDepartmentIds'>,
): readonly string[] {
  switch (grant.dataScope) {
    case 'DEPT_ONLY':
      return role.departmentId ? [role.departmentId] : []
    case 'DEPT_AND_CHILDREN':
      return role.subtreeDepartmentIds ?? []
    case 'CUSTOM':
      return grant.customDepartmentIds ?? []
    case 'ALL':
    case 'SELF_ONLY':
      return []
  }
}

/** 只在诊断时展开来源。覆盖本身不产生权限，命中仅表示该角色的范围包含目标。 */
export function explainScopeGrants(
  principal: DataScopePrincipal,
  permission: Permission,
  target: RowScopeTarget,
) {
  return principal.roles
    .filter((role) => role.permissions.includes(permission) && validBinding(principal, role))
    .map((role) => {
      const grant = effectiveGrant(role, permission)
      const departments = departmentsFor(role, grant)
      return {
        permission,
        roleCode: role.code,
        departmentId: role.departmentId ?? null,
        source: role.source ?? 'manual',
        sourceId: role.sourceId ?? 'manual',
        dataScope: grant.dataScope,
        overridden: grant !== role,
        matched:
          grant.dataScope === 'ALL' ||
          target.ownerId === principal.id ||
          (!!target.departmentId && departments.includes(target.departmentId)) ||
          !!target.departmentIds?.some((id) => departments.includes(id)),
      }
    })
}

interface Authority {
  readonly dataScope: DataScopeType | 'NONE'
  readonly visibleDepartmentIds: readonly string[]
  readonly subtreeDepartmentIds: readonly string[]
  readonly visible: ReadonlySet<string>
  readonly subtree: ReadonlySet<string>
  readonly plan: DataScopePlan
}

// 以只读主体对象为边界，事务复核、重新装载或缩权产生的新主体不会复用原结果。
const authorities = new WeakMap<DataScopePrincipal, Map<Permission, Authority>>()
export function resolveActionAuthority(
  principal: DataScopePrincipal,
  action: Permission,
): Authority {
  let cache = authorities.get(principal)
  if (!cache) {
    cache = new Map()
    authorities.set(principal, cache)
  }
  const cached = cache.get(action)
  if (cached) {
    return cached
  }
  let dataScope: Authority['dataScope'] = 'NONE'
  const visible = new Set<string>()
  const tree = new Set<string>()
  if (!principal.isDisabled) {
    if (principal.isSuperAdmin) {
      dataScope = 'ALL'
    } else {
      for (const role of principal.roles) {
        if (!role.permissions.includes(action) || !validBinding(principal, role)) {
          continue
        }
        const grant = effectiveGrant(role, action)
        if (grant.dataScope === 'ALL') {
          dataScope = 'ALL'
          break
        }
        const ids = departmentsFor(role, grant)
        const scope = ids.length ? grant.dataScope : 'SELF_ONLY'
        if (dataScope === 'NONE' || DATA_SCOPE_RANK[scope] > DATA_SCOPE_RANK[dataScope]) {
          dataScope = scope
        }
        for (const id of ids) {
          visible.add(id)
          if (scope === 'DEPT_AND_CHILDREN') {
            tree.add(id)
          }
        }
      }
    }
  }
  const ownerId = principal.id
  const visibleDepartmentIds = [...visible]
  const plan: DataScopePlan =
    dataScope === 'NONE' || dataScope === 'ALL'
      ? { kind: dataScope }
      : dataScope === 'SELF_ONLY'
        ? { kind: 'SELF', ownerId }
        : dataScope === 'DEPT_ONLY' && visibleDepartmentIds.length === 1
          ? { kind: 'DEPT', ownerId, departmentId: visibleDepartmentIds[0]! }
          : { kind: 'DEPT_SET', ownerId, departmentIds: visibleDepartmentIds }
  const result = {
    dataScope,
    visibleDepartmentIds,
    subtreeDepartmentIds: [...tree],
    visible,
    subtree: tree,
    plan,
  }
  cache.set(action, result)
  return result
}

/** 同一主体的所有部门授权都包含本人。没有归属人列时 SQL 和内存判断都会排除本人分支。 */
export function resolveDataScope(
  principal: DataScopePrincipal,
  actions: ScopeActions,
): DataScopePlan {
  if (typeof actions === 'string') {
    return resolveActionAuthority(principal, actions).plan
  }
  if (actions.length === 1) {
    return resolveActionAuthority(principal, actions[0]!).plan
  }
  if (!actions.length) {
    return { kind: 'NONE' }
  }
  let common: readonly string[] | undefined
  for (const action of actions) {
    const authority = resolveActionAuthority(principal, action)
    if (authority.dataScope === 'NONE') {
      return { kind: 'NONE' }
    }
    if (authority.dataScope === 'ALL') {
      continue
    }
    common = common
      ? common.filter((id) => authority.visible.has(id))
      : authority.visibleDepartmentIds
  }
  if (!common) {
    return { kind: 'ALL' }
  }
  return common.length
    ? { kind: 'DEPT_SET', ownerId: principal.id, departmentIds: common }
    : { kind: 'SELF', ownerId: principal.id }
}

export function createRowAccessCheck(
  principal: DataScopePrincipal,
  actions: ScopeActions,
): (target: RowScopeTarget) => boolean {
  const plan = resolveDataScope(principal, actions)
  if (plan.kind === 'NONE') {
    return () => false
  }
  if (plan.kind === 'ALL') {
    return () => true
  }
  const ids =
    typeof actions === 'string'
      ? resolveActionAuthority(principal, actions).visible
      : new Set(
          plan.kind === 'DEPT_SET'
            ? plan.departmentIds
            : plan.kind === 'DEPT'
              ? [plan.departmentId]
              : [],
        )
  return (target) =>
    (!!target.ownerId && target.ownerId === plan.ownerId) ||
    (!!target.departmentId && ids.has(target.departmentId)) ||
    !!target.departmentIds?.some((id) => ids.has(id))
}
export function canAccessRow(
  principal: DataScopePrincipal,
  actions: ScopeActions,
  target: RowScopeTarget,
) {
  return createRowAccessCheck(principal, actions)(target)
}

export function prepareGrantActor(actor: DataScopePrincipal) {
  return {
    id: actor.id,
    isSuperAdmin: actor.isSuperAdmin,
    isDisabled: actor.isDisabled,
    departmentsInstalled: hasDepartmentScope,
    authorityFor: (action: Permission) => resolveActionAuthority(actor, action),
  }
}
type GrantActor = ReturnType<typeof prepareGrantActor>
export interface TargetUserAuthority {
  readonly id: string
  readonly isSuperAdmin: boolean
  readonly departmentId?: string | null
  readonly roles: readonly GrantTarget[]
}
export type GrantCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }
function deny(reason: string): GrantCheckResult {
  return { allowed: false, reason }
}
const allowed = { allowed: true } as const
const missingCustom = deny('授予自定义数据范围角色时必须明确其自定义部门范围')
const outsideCustom = deny('禁止授予超出当前账号可见范围的自定义部门')

/** 只比较当前操作的授权。空角色没有运行态授权，维护其默认范围仍须受管理操作约束。 */
export function evaluateGrantAuthority(
  actor: GrantActor,
  target: GrantTarget,
  action: Permission,
): GrantCheckResult {
  if (actor.isDisabled) {
    return deny('账号已停用')
  }
  if (target.targetDepartmentId === null && requiresDepartment(target)) {
    return deny('本部门和部门子树角色必须指定适用部门')
  }
  if (
    target.targetDepartmentId != null &&
    (!actor.departmentsInstalled || !isDepartmentRoleAllowed(target))
  ) {
    return deny('部门授权不能包含全局操作、全部或自定义数据范围')
  }
  if (actor.isSuperAdmin) {
    return allowed
  }
  if (actor.authorityFor(action).dataScope === 'NONE') {
    return deny('当前账号无权执行该管理操作')
  }
  for (const permission of target.permissions.length ? target.permissions : [action]) {
    const authority = actor.authorityFor(permission)
    if (authority.dataScope === 'NONE') {
      return deny(`禁止授予当前账号未持有的权限点：${permission}`)
    }
    if (authority.dataScope === 'ALL') {
      continue
    }
    const grant = effectiveGrant(target, permission)
    const scope =
      actor.departmentsInstalled || grant.dataScope === 'ALL' ? grant.dataScope : 'SELF_ONLY'
    if (scope === 'CUSTOM') {
      if (!grant.customDepartmentIds?.length) {
        return missingCustom
      }
      if (grant.customDepartmentIds.some((id) => !authority.visible.has(id))) {
        return outsideCustom
      }
    }
    if (DATA_SCOPE_RANK[scope] > DATA_SCOPE_RANK[authority.dataScope]) {
      return deny(`禁止授予超出当前账号数据范围（${authority.dataScope}）的权限：目标范围 ${scope}`)
    }
    const department = target.targetDepartmentId
    if (
      scope === 'DEPT_AND_CHILDREN' &&
      (!authority.subtree.size ||
        (department !== undefined && (!department || !authority.subtree.has(department))))
    ) {
      return deny('禁止向非当前账号子树闭合可见部门的用户授予部门及子部门数据范围角色')
    }
    if (
      scope === 'DEPT_ONLY' &&
      (!authority.visible.size ||
        (department !== undefined && (!department || !authority.visible.has(department))))
    ) {
      return deny('禁止向当前账号不可见部门的用户授予本部门数据范围角色')
    }
  }
  return allowed
}

/** 目标包含未软删的停用角色。操作本人的限制由具体业务另行检查。 */
export function evaluateTargetUserAuthority(
  actor: GrantActor,
  target: TargetUserAuthority,
  action: Permission,
): GrantCheckResult {
  if (actor.isDisabled || actor.authorityFor(action).dataScope === 'NONE') {
    return deny('当前账号无权执行该管理操作')
  }
  if (actor.isSuperAdmin || actor.id === target.id) {
    return allowed
  }
  if (target.isSuperAdmin) {
    return deny('非超级管理员禁止操作超级管理员账号')
  }
  for (const role of target.roles) {
    const check = evaluateGrantAuthority(
      actor,
      { ...role, targetDepartmentId: role.targetDepartmentId ?? null },
      action,
    )
    if (!check.allowed) {
      return check === missingCustom || check === outsideCustom
        ? deny('禁止操作持有超出当前账号可见范围自定义部门角色的目标用户')
        : check
    }
  }
  return allowed
}

/** 缓存不能复活离任、缺少授权部门或裁剪模块后已不可达的范围。 */
export function isDataScopeReachable(
  principal: Pick<AuthenticatedUser, 'departmentId' | 'departmentName' | 'departmentIds' | 'roles'>,
  installed: boolean,
) {
  if (
    !installed &&
    (principal.departmentId !== null ||
      principal.departmentName != null ||
      principal.departmentIds?.length)
  ) {
    return false
  }
  return principal.roles.every((role) => {
    if (!validBinding(principal, role)) {
      return false
    }
    const scopes = [role, ...role.scopeOverrides]
    if (
      !installed &&
      scopes.some((grant) => grant.dataScope === 'CUSTOM' || grant.customDepartmentIds.length)
    ) {
      return false
    }
    return scopes.some(({ dataScope }) => dataScope === 'DEPT_AND_CHILDREN')
      ? !!role.departmentId && !!role.subtreeDepartmentIds?.includes(role.departmentId)
      : !role.subtreeDepartmentIds?.length
  })
}
