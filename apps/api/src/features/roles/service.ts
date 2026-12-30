import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService, withAuditActor } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import {
  toAuthzPrincipalSlice,
  assertCanGrantRole,
  assertCanManageTargetUser,
  assertDataScopeAccess,
  type AuthenticatedUser,
} from '#shared/data-scope/access'
import {
  isDepartmentRoleAllowed,
  requiresDepartment,
  resolveDataScope,
} from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  buildOffsetPage,
  MAX_ROLES_PER_USER,
  hasProvidedField,
  ROLE_SYSTEM_LOCKED_FIELDS,
  RoleSchema,
  type CreateRoleInput,
  type ListRoleMembersInput,
  type ListRolesInput,
  type RoleMemberIdsInput,
  type RoleScopeOverride,
  type UpdateRoleInput,
} from '@verluma/contract'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import {
  evaluateSystemRoleUpdate,
  findUnknownPermissions,
  normalizeCustomDepartmentIds,
  toRole,
  toRoleMember,
  type RoleWithDepartments,
} from './logic.ts'
import {
  assignRoleMembersRepo,
  createRoleRepo,
  lockReferencedDepartments,
  hasNewRoleMembersRepo,
  listRoleMemberIdsRepo,
  lockRoleMembersRepo,
  ROLE_MEMBER_BATCH_SIZE,
  findRoleSystemFlagRepo,
  lockMemberTargetsRepo,
  findRoleByIdRepo,
  findTargetUsersForRoleRepo,
  listRoleMembersRepo,
  roleExistsRepo,
  roleBindingKindsRepo,
  listRolesRepo,
  removeRoleMembersRepo,
  softDeleteRoleRepo,
  updateRoleRepo,
} from './repo.ts'

function validateScopeMode(scope: CreateRoleInput['dataScope'] | undefined) {
  if (!hasDepartmentScope && scope !== undefined && scope !== 'ALL' && scope !== 'SELF_ONLY') {
    return appError('UNPROCESSABLE_ENTITY', { reason: '未安装部门模块，角色范围仅支持本人或全部' })
  }
  return Effect.void
}

function validateBinding(grant: ReturnType<typeof roleGrant>) {
  if (requiresDepartment(grant) && !isDepartmentRoleAllowed(grant)) {
    return appError('UNPROCESSABLE_ENTITY', {
      reason: '部门角色不能包含全局操作、全部或自定义数据范围，请调整权限或范围',
    })
  }
  return Effect.void
}

function validatePermissions(permissions: readonly string[]) {
  const unknown = findUnknownPermissions(permissions)
  if (unknown.length > 0) {
    return appError('UNPROCESSABLE_ENTITY', {
      reason: `包含未登记的权限点：${unknown.join(', ')}`,
    })
  }
  return Effect.void
}

function roleGrant({ role, customDepartmentIds }: RoleWithDepartments) {
  return {
    dataScope: role.dataScope,
    permissions: role.permissions,
    scopeOverrides: role.scopeOverrides,
    customDepartmentIds,
  }
}

/** PATCH 省略覆盖时仅保留仍有权限的项，显式提交时整组替换。 */
const resolveOverrides = Effect.fnUntraced(function* (
  permissions: CreateRoleInput['permissions'],
  input: CreateRoleInput['scopeOverrides'],
  previous: readonly RoleScopeOverride[],
) {
  const granted = new Set(permissions)
  if (input === undefined) {
    return previous.filter(({ permission }) => granted.has(permission))
  }
  const parsed = RoleSchema.shape.scopeOverrides.safeParse(input)
  if (!parsed.success || parsed.data.some(({ permission }) => !granted.has(permission))) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '单项范围配置无效或权限点未授予' })
  }
  for (const { dataScope } of parsed.data) {
    yield* validateScopeMode(dataScope)
  }
  return parsed.data
})

/** 把归一化决策映射为最终部门 ID 列表，`empty` 决策统一转 422 */
const resolveCustomDepartments = Effect.fnUntraced(function* (
  dataScope: CreateRoleInput['dataScope'],
  raw: readonly string[] | undefined,
) {
  return yield* match(normalizeCustomDepartmentIds(dataScope, raw))
    .with({ kind: 'ok' }, ({ departmentIds }) => Effect.succeed(departmentIds))
    .with({ kind: 'empty' }, () =>
      appError('UNPROCESSABLE_ENTITY', { reason: '自定义数据权限至少需要选择一个部门' }),
    )
    .exhaustive()
})

/** 校验自定义数据范围部门均存在且未软删除 */
const assertActiveCustomDepartments = Effect.fnUntraced(function* ({
  customDepartmentIds,
  scopeOverrides,
}: Pick<ReturnType<typeof roleGrant>, 'customDepartmentIds' | 'scopeOverrides'>) {
  if (!hasDepartmentScope) {
    return
  }
  const departmentIds = [
    ...new Set([
      ...customDepartmentIds,
      ...scopeOverrides.flatMap((entry) => entry.customDepartmentIds),
    ]),
  ]
  if (departmentIds.length === 0) {
    return
  }
  const found = yield* lockReferencedDepartments(departmentIds)
  if (found.length !== departmentIds.length) {
    return yield* appError('NOT_FOUND', { resource: '自定义数据范围部门' })
  }
})

export const listRoles = Effect.fn('roles.list')(function* (input: ListRolesInput) {
  const { rows, total } = yield* listRolesRepo(input)
  return buildOffsetPage({
    items: rows.map(toRole),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getRoleById = Effect.fn('roles.getById')(function* (id: string) {
  const row = yield* findRoleByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '角色' })
  }
  return toRole(row)
})

export const createRole = Effect.fn('roles.create')(function* (input: CreateRoleInput) {
  const { id: actorId } = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  yield* validateScopeMode(input.dataScope)
  yield* validatePermissions(input.permissions)
  const scopeOverrides = yield* resolveOverrides(input.permissions, input.scopeOverrides, [])
  const customDepartmentIds = yield* resolveCustomDepartments(
    input.dataScope,
    input.customDepartmentIds,
  )
  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockMemberTargetsRepo([actorId])
      const user = yield* reauthorizeLockedActor(actorId, 'role:write')
      const grant = {
        dataScope: input.dataScope,
        permissions: input.permissions,
        customDepartmentIds,
        scopeOverrides,
      }
      yield* assertCanGrantRole(user, grant, 'role:write')
      yield* validateBinding(grant)
      // 部门有效性校验移入事务并使用 FOR SHARE，防止并发软删部门后写入悬空 role_departments
      yield* assertActiveCustomDepartments(grant)
      const created = yield* createRoleRepo(
        { ...input, scopeOverrides },
        customDepartmentIds,
        user.id,
      )
      const dto = toRole(created)
      yield* audit
        .record('role', { action: 'role:create', resourceId: dto.id, afterSnapshot: dto })
        .pipe(withAuditActor(user))
      return dto
    }),
  )
})

const immutableRoleAuthorization = () =>
  appError('IMMUTABLE_RESOURCE', { resource: '系统内置角色授权配置', operation: '修改' })

export const updateRole = Effect.fn('roles.update')(function* (input: UpdateRoleInput) {
  const { id: actorId } = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  // 查询、双向防越级校验、更新与审计收口到同一事务，提交后再通过 onAfterCommit 递增 authz:ver
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const touchesAuthorization = hasProvidedField(input, ROLE_SYSTEM_LOCKED_FIELDS)
      const probe = yield* findRoleSystemFlagRepo(input.id)
      // 内置角色授权不可修改，无需锁定其成员；操作者仍须在锁内复核。
      const lockedMembers =
        probe && !probe.isSystem ? yield* lockRoleMembersRepo(input.id, actorId) : undefined
      if (lockedMembers === undefined) {
        yield* lockMemberTargetsRepo([actorId])
      }
      const user = yield* reauthorizeLockedActor(actorId, 'role:write')
      if (probe?.isSystem && touchesAuthorization) {
        if (!user.isSuperAdmin) {
          return yield* appError(
            'FORBIDDEN',
            { action: 'role:write' },
            { why: '非超级管理员禁止修改系统内置角色' },
          )
        }
        return yield* immutableRoleAuthorization()
      }
      const before = yield* findRoleByIdRepo(input.id, 'update')
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '角色' })
      }
      if (before.role.isSystem && !user.isSuperAdmin) {
        return yield* appError(
          'FORBIDDEN',
          { action: 'role:write' },
          { why: '非超级管理员禁止修改系统内置角色' },
        )
      }
      yield* match(evaluateSystemRoleUpdate(before.role.isSystem, input))
        .with({ kind: 'allow' }, () => Effect.void)
        .with({ kind: 'immutable_authz_fields' }, immutableRoleAuthorization)
        .exhaustive()
      let patch = input
      if (!before.role.isSystem) {
        yield* validateScopeMode(input.dataScope)
        if (input.permissions) {
          yield* validatePermissions(input.permissions)
        }
        const previousGrant = roleGrant(before)
        yield* assertCanGrantRole(user, previousGrant, 'role:write')
        const nextDataScope =
          input.dataScope ??
          (hasDepartmentScope || before.role.dataScope === 'ALL'
            ? before.role.dataScope
            : 'SELF_ONLY')
        const nextCustomDepartmentIds = yield* resolveCustomDepartments(
          nextDataScope,
          input.customDepartmentIds ?? before.customDepartmentIds,
        )
        const permissions = input.permissions ?? before.role.permissions
        const scopeOverrides = yield* resolveOverrides(
          permissions,
          input.scopeOverrides,
          before.role.scopeOverrides,
        )
        if (input.permissions !== undefined || input.scopeOverrides !== undefined) {
          patch = { ...input, scopeOverrides }
        }
        const nextGrant = {
          dataScope: nextDataScope,
          permissions,
          scopeOverrides,
          customDepartmentIds: nextCustomDepartmentIds,
        }
        yield* assertCanGrantRole(user, nextGrant, 'role:write')
        yield* assertActiveCustomDepartments(nextGrant)
        // 展示字段和授权配置共用成员范围检查，避免仅传名称绕过管理限制。
        if (
          lockedMembers !== undefined &&
          (yield* hasNewRoleMembersRepo(input.id, lockedMembers))
        ) {
          return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '角色成员' })
        }
        // 既有授权不会随角色编辑改写适用部门。即使超管也不能把局部授权改成全局操作。
        if (touchesAuthorization) {
          yield* validateBinding(nextGrant)
          const kinds = yield* roleBindingKindsRepo(input.id)
          if (kinds.restricted && !isDepartmentRoleAllowed(nextGrant)) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: '该角色已有部门或外部授权，不允许增加全局操作、全部或自定义数据范围',
            })
          }
          if (kinds.global && requiresDepartment(nextGrant)) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: '该角色已有全局授权，请先解除后再设置部门范围',
            })
          }
        }
        // 超管通过全部成员权限检查，但仍须执行锁后的成员复核。
        if (!user.isSuperAdmin) {
          const departments = new Set<string | null>()
          let after: string | undefined
          do {
            const ids = yield* listRoleMemberIdsRepo(input.id, after)
            const members = yield* loadManageableUsers(user, ids)
            for (const member of members) {
              for (const binding of member.authorityRoles) {
                if (binding.id === before.role.id) {
                  departments.add(binding.targetDepartmentId)
                }
              }
            }
            after = ids.length === ROLE_MEMBER_BATCH_SIZE ? ids.at(-1) : undefined
          } while (after !== undefined)
          for (const targetDepartmentId of departments) {
            yield* assertCanGrantRole(user, { ...previousGrant, targetDepartmentId }, 'role:write')
            yield* assertCanGrantRole(user, { ...nextGrant, targetDepartmentId }, 'role:write')
          }
        }
      }
      const updated = yield* updateRoleRepo(patch, user.id)
      const dto = yield* match(updated)
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '角色' }))
        .with({ status: 'immutable' }, immutableRoleAuthorization)
        .with({ status: 'updated' }, (row) => Effect.succeed(toRole(row)))
        .exhaustive()
      yield* audit
        .record('role', {
          action: 'role:update',
          resourceId: dto.id,
          beforeSnapshot: toRole(before),
          afterSnapshot: dto,
        })
        .pipe(withAuditActor(user))
      yield* db.onAfterCommit(authz.invalidatePolicyCache())
      return dto
    }),
  )
})

export const removeRole = Effect.fn('roles.remove')(function* (id: string) {
  const { id: actorId } = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockMemberTargetsRepo([actorId])
      const user = yield* reauthorizeLockedActor(actorId, 'role:write')
      const before = yield* findRoleByIdRepo(id, 'update')
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '角色' })
      }
      // 双向防越级：低权管理员严禁删除权限或数据范围高于自身的自定义角色
      yield* assertCanGrantRole(user, roleGrant(before), 'role:write')
      if (before.role.isSystem) {
        return yield* appError('IMMUTABLE_RESOURCE', {
          resource: '系统内置角色',
          operation: '删除',
        })
      }
      if (!(yield* softDeleteRoleRepo(id, user.id))) {
        return yield* appError('DEPENDENCY_IN_USE', { resource: '角色', dependent: '关联用户' })
      }
      yield* audit
        .record('role', {
          action: 'role:delete',
          resourceId: id,
          beforeSnapshot: toRole(before),
        })
        .pipe(withAuditActor(user))
      yield* db.onAfterCommit(authz.invalidatePolicyCache())
      return { id, deleted: true as const }
    }),
  )
})

/** 统一装载目标用户并完成 404、双向防越级与行级数据范围校验 */
const loadManageableUsers = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  userIds: readonly string[],
) {
  const users = yield* findTargetUsersForRoleRepo(userIds)
  if (users.length !== userIds.length) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  for (const target of users) {
    yield* assertCanManageTargetUser(
      actor,
      {
        id: target.id,
        isSuperAdmin: target.isSuperAdmin,
        departmentId: target.departmentId,
        roles: target.authorityRoles,
      },
      'role:write',
    )
    for (const departmentId of target.departmentIds.length ? target.departmentIds : [null]) {
      yield* assertDataScopeAccess(actor, 'role:write', {
        resourceLabel: '用户',
        departmentId,
        ownerId: target.id,
      })
    }
  }
  return users
})

/** 事务提交后逐用户失效权限主体缓存（并发上限 5，失败由 onAfterCommit 记录告警） */
const invalidateUsersCache = <E>(
  invalidate: (userId: string) => Effect.Effect<unknown, E>,
  userIds: readonly string[],
) =>
  Effect.validate(userIds, (userId) => invalidate(userId), {
    concurrency: 5,
    discard: true,
  })

export const listRoleMembers = Effect.fn('roles.listMembers')(function* (
  input: ListRoleMembersInput,
) {
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  yield* authz.authorize({
    principal: toAuthzPrincipalSlice(actor),
    action: 'user:read',
    resource: GLOBAL_RESOURCE,
  })
  const existing = yield* roleExistsRepo(input.id)
  if (!existing) {
    return yield* appError('NOT_FOUND', { resource: '角色' })
  }
  const { rows, total } = yield* listRoleMembersRepo(
    input,
    resolveDataScope(actor, ['role:read', 'user:read']),
  )
  return buildOffsetPage({
    items: rows.map(toRoleMember),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const assignRoleMembers = Effect.fn('roles.assignMembers')(function* (
  input: RoleMemberIdsInput,
) {
  const { id: actorId } = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const userIds = [...new Set(input.userIds.map((id) => id.toLowerCase()))]

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockMemberTargetsRepo([actorId, ...userIds])
      const actor = yield* reauthorizeLockedActor(actorId, 'role:write')
      const role = yield* findRoleByIdRepo(input.id, 'update')
      if (!role) {
        return yield* appError('NOT_FOUND', { resource: '角色' })
      }
      yield* match(role.role.status)
        .with('active', () => Effect.void)
        .with('disabled', () =>
          appError('UNPROCESSABLE_ENTITY', { reason: '目标角色已停用，无法分配成员' }),
        )
        .exhaustive()
      const grant = roleGrant(role)
      yield* assertCanGrantRole(actor, { ...grant, targetDepartmentId: null }, 'role:write')
      if (userIds.includes(actor.id.toLowerCase())) {
        return yield* appError(
          'FORBIDDEN',
          { action: 'role:write' },
          { why: '禁止将成员分配给当前操作者自身' },
        )
      }
      const targets = yield* loadManageableUsers(actor, userIds)
      if (
        targets.some(
          ({ authorityRoles }) =>
            new Set(authorityRoles.map(({ id }) => id)).size >= MAX_ROLES_PER_USER &&
            !authorityRoles.some(({ id }) => id === input.id),
        )
      ) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: `每个用户最多分配 ${MAX_ROLES_PER_USER} 个角色`,
        })
      }
      const changedIds = yield* assignRoleMembersRepo(input.id, userIds)
      yield* audit
        .record('role', {
          action: 'role:assign-members',
          resourceId: role.role.id,
          afterSnapshot: { userIds },
        })
        .pipe(withAuditActor(actor))
      yield* db.onAfterCommit(
        invalidateUsersCache((uid) => authz.invalidateUserCache(uid), changedIds),
      )
      return { assignedCount: changedIds.length }
    }),
  )
})

export const removeRoleMembers = Effect.fn('roles.removeMembers')(function* (
  input: RoleMemberIdsInput,
) {
  const { id: actorId } = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const userIds = [...new Set(input.userIds.map((id) => id.toLowerCase()))]

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockMemberTargetsRepo([actorId, ...userIds])
      const actor = yield* reauthorizeLockedActor(actorId, 'role:write')
      const role = yield* findRoleByIdRepo(input.id, 'update')
      if (!role) {
        return yield* appError('NOT_FOUND', { resource: '角色' })
      }
      const grant = roleGrant(role)
      yield* assertCanGrantRole(actor, grant, 'role:write')
      if (userIds.includes(actor.id.toLowerCase())) {
        return yield* appError(
          'FORBIDDEN',
          { action: 'role:write' },
          { why: '禁止移除当前操作者自身所属角色' },
        )
      }
      yield* loadManageableUsers(actor, userIds)
      const changedIds = yield* removeRoleMembersRepo(input.id, userIds)
      yield* audit
        .record('role', {
          action: 'role:remove-members',
          resourceId: role.role.id,
          beforeSnapshot: { userIds },
        })
        .pipe(withAuditActor(actor))
      yield* db.onAfterCommit(
        invalidateUsersCache((uid) => authz.invalidateUserCache(uid), changedIds),
      )
      return { removedCount: changedIds.length }
    }),
  )
})
