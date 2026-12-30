import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService, withAuditActor } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { InboxService } from '#infra/inbox.layer'
import { LogDrainService } from '#infra/log-drain.layer'
import { toLoginSecurityLogEvent } from '#infra/security-log-event'
import { SessionStoreService } from '#infra/session-store'
import {
  toAuthzPrincipalSlice,
  assertCanGrantRole,
  assertCanManageTargetUser,
  assertDataScopeAccess,
  type AuthenticatedUser,
} from '#shared/data-scope/access'
import {
  canAccessRow,
  createRowAccessCheck,
  evaluateTargetUserAuthority,
  explainScopeGrants,
  prepareGrantActor,
  resolveActionAuthority,
  resolveDataScope,
} from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { hashNewPassword } from '#shared/password'
import { loadPrincipalFromDb, reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  buildOffsetPage,
  MAX_ROLES_PER_USER,
  USER_PATCH_FIELDS,
  type AdminUser,
  type AssignUserRolesInput,
  type BatchRemoveUsersInput,
  type BatchUserStatusInput,
  type CreateUserInput,
  type DiagnoseAccessInput,
  type DiagnoseAccessOutput,
  type ListUsersInput,
  type ResetUserPasswordInput,
  type UpdateUserInput,
  type UserSessionIdInput,
} from '@verluma/contract'

import { toOnlineSession } from '../auth/logic.ts'
import {
  buildSoftDeletedIdentity,
  canManageUnassignedDepartmentUser,
  evaluateSuperAdminDisableGuard,
  evaluateUserSelfMutation,
  groupRoleBindingsByUser,
  shouldInvalidateAuthzCacheOnUserUpdate,
  summarizeRoles,
  toAdminUser,
} from './logic.ts'
import { prepareUserProvisioning } from './provisioning.ts'
import {
  beginAccessSnapshot,
  clearDepartmentsLeadersRepo,
  createUserRepo,
  deleteUserRolesRepo,
  deleteUsersRolesRepo,
  insertSessionRevokedLoginLogRepo,
  lockReferencedDepartments,
  findRolesByIdsRepo,
  findUserDetailByIdRepo,
  findUserDetailsByIdsRepo,
  findUserScopeTargetByIdRepo,
  listUsersRepo,
  lockTargetUsersRepo,
  changeUserRolesRepo,
  changeUserMembershipsRepo,
  softDeleteUserRepo,
  softDeleteUsersRepo,
  updateUserMustChangePasswordRepo,
  updateUserPasswordRepo,
  updateUserRepo,
  updateUsersStatusRepo,
} from './repo.ts'

const assertGrantableRoleIds = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  roleIds: readonly string[],
  targetDepartmentId: string | null,
) {
  const uniqueRoleIds = [...new Set(roleIds)]
  if (uniqueRoleIds.length === 0) {
    return
  }
  const foundRoles = yield* findRolesByIdsRepo(uniqueRoleIds)
  if (foundRoles.length !== uniqueRoleIds.length) {
    return yield* appError('NOT_FOUND', { resource: '启用状态的角色' })
  }
  for (const role of foundRoles) {
    yield* assertCanGrantRole(actor, { ...role, targetDepartmentId }, 'user:write')
  }
})

type UserDetails = Effect.Success<ReturnType<typeof findUserDetailsByIdsRepo>>[number]

/** 账号级变更覆盖全部有效任职。未任职账号仍按无部门记录或本人判断。 */
const assertAccountAccess = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  detail: UserDetails,
) {
  const { user, authorityRoles } = detail
  yield* assertCanManageTargetUser(actor, { ...user, roles: authorityRoles }, 'user:write')
  for (const departmentId of user.departmentIds.length ? user.departmentIds : [null]) {
    yield* assertDataScopeAccess(actor, 'user:write', {
      resourceLabel: '用户',
      departmentId,
      ownerId: user.id,
    })
  }
})

/** 兼职或单部门授权仅检查本次变化，不能借此修改超管或本人的授权。 */
const loadManageableUser = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  userId: string,
  local = false,
) {
  const [detail] = yield* findUserDetailsByIdsRepo([userId])
  if (!detail) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  if (local) {
    if (!actor.isSuperAdmin && (detail.user.isSuperAdmin || actor.id === detail.user.id)) {
      return yield* appError('FORBIDDEN', { action: 'user:write' })
    }
  } else {
    yield* assertAccountAccess(actor, detail)
  }
  return detail
})

/**
 * 同事务锁定全部启用超管（按 id 固定加锁顺序，串行化并发超管禁用并规避死锁），
 * 随后校验本次禁用后仍至少保留一名启用超管，否则拒绝，防止全库启用超管被清零锁死系统。
 */
const assertSuperAdminSurvivorGuard = Effect.fnUntraced(function* (
  disablingUserIds: readonly string[],
  activeSuperAdminIds: readonly string[],
) {
  yield* match(evaluateSuperAdminDisableGuard({ activeSuperAdminIds, disablingUserIds }))
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'deny' }, ({ why }) => appError('FORBIDDEN', { action: 'user:write' }, { why }))
    .exhaustive()
})

// 外部托管账号的凭据和恢复权限归身份来源管理，超管也不能从本地入口绕过。
function assertLocallyManaged(user: UserDetails['user']) {
  return user.enterpriseManaged
    ? appError(
        'FORBIDDEN',
        { action: 'user:write' },
        { why: '企业托管账号不允许本地重置密码或启用' },
      )
    : Effect.void
}

/** 校验目标部门（含清空为无部门）是否在操作者可管辖的数据范围内 */
const assertTargetDepartments = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  ids: readonly string[],
) {
  if (!ids.length) {
    if (
      !canManageUnassignedDepartmentUser({
        isSuperAdmin: actor.isSuperAdmin,
        dataScope: resolveActionAuthority(actor, 'user:write').dataScope,
      })
    ) {
      return yield* appError('DATA_SCOPE_DENIED', { resource: '无归属部门用户' })
    }
    return
  }
  for (const departmentId of ids) {
    yield* assertDataScopeAccess(actor, 'user:write', {
      resourceLabel: '用户目标部门',
      departmentId,
    })
  }
  const found = yield* lockReferencedDepartments(ids, true)
  if (found.length !== ids.length) {
    return yield* appError('NOT_FOUND', { resource: '启用状态的部门' })
  }
})

const changeMemberships = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  before: UserDetails,
  input: UpdateUserInput,
) {
  if (input.departmentId === undefined && !input.addDepartmentIds && !input.removeDepartmentIds) {
    return
  }
  const { user } = before
  const current = new Set(user.memberships.map(({ id }) => id))
  const primary = input.departmentId === undefined ? user.departmentId : input.departmentId
  const remove = new Set(input.removeDepartmentIds)
  const add = new Set(input.addDepartmentIds)
  if (user.departmentId && user.departmentId !== primary && !add.has(user.departmentId)) {
    remove.add(user.departmentId)
  }
  if (input.departmentId) {
    add.add(input.departmentId)
  }
  const next = current.difference(remove).union(add)
  // 先校验本次操作的部门，再检查主部门约束，避免用错误类型反查不可见的任职。
  for (const departmentId of remove) {
    yield* assertDataScopeAccess(actor, 'user:write', {
      resourceLabel: '用户任职部门',
      departmentId,
    })
  }
  if (!next.size || add.size) {
    yield* assertTargetDepartments(actor, [...add])
  }
  if (primary && remove.has(primary)) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: '解除主部门任职前请先指定新主部门或清空全部任职',
    })
  }
  if (!primary && next.size) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '有任职的用户必须指定主部门' })
  }
  for (const grant of before.authorityRoles) {
    if (!grant.departmentId) {
      continue
    }
    if (remove.has(grant.departmentId)) {
      yield* assertCanGrantRole(actor, grant, 'user:write')
    }
    if (add.has(grant.departmentId) && !current.has(grant.departmentId)) {
      return yield* appError(
        'CONFLICT',
        { resource: '部门授权' },
        { why: '新增任职前需先核对遗留部门授权' },
      )
    }
  }
  const removed = current.intersection(remove)
  yield* changeUserMembershipsRepo(user.id, primary, [...next], [...removed])
  return before.authorityRoles
    .filter(({ departmentId }) => departmentId && removed.has(departmentId))
    .map(({ roleId, departmentId, source, sourceId, status, active }) => ({
      roleId,
      departmentId,
      source,
      sourceId,
      status,
      active,
    }))
})

/** 同事务写入后回读最新用户详情；若同事务内回读缺失则属于内部不变式异常而非 404 */
const requireUserDetailById = Effect.fnUntraced(function* (userId: string) {
  const detail = yield* findUserDetailByIdRepo(userId)
  if (!detail) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: `同事务写入用户 ${userId} 后未能回读详情`,
    })
  }
  return detail
})

// 成员关系要求双方的读权限。整页只求值一次，管理态授权核对仍用未裁剪的原始绑定。
const roleBindingProjection = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  filtering: boolean,
) {
  const authz = yield* AuthzService
  const decision = yield* authz.evaluate({
    principal: toAuthzPrincipalSlice(actor),
    action: 'role:read',
    resource: GLOBAL_RESOURCE,
  })
  const allowed = decision.allowed && !decision.errors.length
  if (filtering && !allowed) {
    return yield* appError('FORBIDDEN', { action: 'role:read' })
  }
  const mayRead = createRowAccessCheck(actor, 'user:read')
  const mayReadGrant = createRowAccessCheck(actor, ['user:read', 'role:read'])
  return (dto: AdminUser): AdminUser => {
    const ownerId = dto.id
    const primaryVisible = mayRead({ ownerId, departmentId: dto.departmentId })
    const canSeeRoles = allowed && mayReadGrant({ ownerId, departmentIds: dto.departmentIds })
    const grants = canSeeRoles
      ? dto.roleBindings.filter((grant) =>
          mayReadGrant({ ownerId, departmentId: grant.departmentId ?? dto.departmentId }),
        )
      : []
    return {
      ...dto,
      ...(!primaryVisible && { departmentId: null, departmentName: null, departmentCode: null }),
      departmentIds: dto.departmentIds.filter((departmentId) => mayRead({ ownerId, departmentId })),
      memberships: dto.memberships.filter(({ id }) => mayRead({ ownerId, departmentId: id })),
      ...summarizeRoles(grants),
      ...(!canSeeRoles && { roleBindingsHidden: true as const }),
    }
  }
})

export const listUsers = Effect.fn('users.list')(function* (input: ListUsersInput) {
  const actor = yield* CurrentActor
  const project = yield* roleBindingProjection(actor, !!input.roleId)
  const { rows, roleBindings, total } = yield* listUsersRepo(
    input,
    resolveDataScope(actor, input.roleId ? ['user:read', 'role:read'] : 'user:read'),
  )
  const bindingsByUser = groupRoleBindingsByUser(roleBindings)

  return buildOffsetPage({
    items: rows.map((entry) =>
      project(
        toAdminUser({
          user: entry.user,
          departmentCode: entry.departmentCode,
          departmentName: entry.departmentName,
          roleBindings: bindingsByUser.get(entry.user.id) ?? [],
        }),
      ),
    ),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getUserById = Effect.fn('users.getById')(function* (id: string) {
  const actor = yield* CurrentActor
  const found = yield* findUserDetailByIdRepo(id)
  if (!found) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  yield* assertDataScopeAccess(actor, 'user:read', {
    resourceLabel: '用户',
    departmentIds: found.user.departmentIds,
    ownerId: found.user.id,
  })
  return (yield* roleBindingProjection(actor, false))(toAdminUser(found))
})

// 写和读可来自不同角色。用写入后的归属检查响应，避免调岗后继续返回完整详情。
const userWriteResult = Effect.fnUntraced(function* (actor: AuthenticatedUser, dto: AdminUser) {
  if (canAccessRow(actor, 'user:read', { ownerId: dto.id, departmentIds: dto.departmentIds })) {
    const authz = yield* AuthzService
    const decision = yield* authz.evaluate({
      principal: toAuthzPrincipalSlice(actor),
      action: 'user:read',
      resource: GLOBAL_RESOURCE,
    })
    if (decision.allowed && !decision.errors.length) {
      return (yield* roleBindingProjection(actor, false))(dto)
    }
  }
  return { id: dto.id }
})

export const createUser = Effect.fn('users.create')(function* (input: CreateUserInput) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  // 密码哈希（异步 scrypt）在进入数据库事务前完成，避免长时间占用事务连接
  const provisioning = yield* prepareUserProvisioning(input)

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const departmentId =
        input.departmentId === undefined ? actor.departmentId : input.departmentId
      const departmentIds = [
        ...new Set([...(departmentId ? [departmentId] : []), ...(input.departmentIds ?? [])]),
      ]
      if (
        (!departmentId && departmentIds.length) ||
        (!input.departmentId && input.departmentRoleIds?.length)
      ) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: '任职与部门授权须先指定主部门' })
      }
      if (
        new Set([...input.roleIds, ...(input.departmentRoleIds ?? [])]).size > MAX_ROLES_PER_USER
      ) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: `每个用户最多分配 ${MAX_ROLES_PER_USER} 个角色`,
        })
      }
      yield* assertTargetDepartments(actor, departmentIds)
      yield* assertGrantableRoleIds(actor, input.roleIds, null)
      yield* assertGrantableRoleIds(actor, input.departmentRoleIds ?? [], departmentId)
      const createdId = yield* createUserRepo(
        { ...input, departmentId, departmentIds },
        provisioning,
      )
      const detail = yield* requireUserDetailById(createdId)
      const dto = toAdminUser(detail)
      yield* audit
        .record('user', {
          action: 'user:create',
          resourceId: dto.id,
          afterSnapshot: dto,
        })
        .pipe(withAuditActor(actor))
      return yield* userWriteResult(actor, dto)
    }),
  )
})

/** 在账号写事务内清除会话和待验证挑战。缓存与推送各自注册，任一通知失败都不影响另一项。 */
const revokeAccountSessions = Effect.fnUntraced(function* (target: string | readonly string[]) {
  const db = yield* DbService
  const authz = yield* AuthzService
  const sessionStore = yield* SessionStoreService
  const sse = Option.getOrUndefined(yield* Effect.serviceOption(SseHubService))
  if (typeof target === 'string') {
    yield* sessionStore.revokeUserSessions(target)
  } else {
    yield* sessionStore.revokeUsersSessions(target)
  }
  const ids = typeof target === 'string' ? [target] : target
  yield* db.onAfterCommit(
    Effect.validate(ids, (id) => authz.invalidateUserCache(id), { concurrency: 5, discard: true }),
  )
  if (sse) {
    yield* db.onAfterCommit(
      Effect.forEach(ids, (id) => sse.disconnectUser(id), { concurrency: 5, discard: true }),
    )
  }
})

export const updateUser = Effect.fn('users.update')(function* (input: UpdateUserInput) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  yield* match(
    evaluateUserSelfMutation(requestActor, input.id, {
      kind: 'update_status',
      nextStatus: input.status,
    }),
  )
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'deny' }, ({ why }) => appError('FORBIDDEN', { action: 'user:write' }, { why }))
    .exhaustive()

  const after = yield* db.withTransaction(
    Effect.gen(function* () {
      const activeSuperAdminIds = yield* lockTargetUsersRepo(
        [requestActor.id, input.id],
        input.status === 'disabled',
      )
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const local =
        Boolean(input.addDepartmentIds?.length || input.removeDepartmentIds?.length) &&
        input.departmentId === undefined &&
        USER_PATCH_FIELDS.every((field) => input[field] === undefined)
      const beforeDetail = yield* loadManageableUser(actor, input.id, local)
      if (input.status === 'active') {
        yield* assertLocallyManaged(beforeDetail.user)
      }
      const revokedRoleBindings = yield* changeMemberships(actor, beforeDetail, input)
      // 禁用启用超管前，先在事务内锁定全部启用超管并校验剩余数量，防止并发互禁把启用超管清零
      if (input.status === 'disabled' && beforeDetail.user.isSuperAdmin) {
        yield* assertSuperAdminSurvivorGuard([beforeDetail.user.id], activeSuperAdminIds)
      }

      const afterDetail = yield* updateUserRepo(input, {
        allowSuperAdminTarget: actor.isSuperAdmin,
      })
      if (!afterDetail) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }

      if (input.status === 'disabled') {
        yield* revokeAccountSessions(afterDetail.user.id)
      } else if (shouldInvalidateAuthzCacheOnUserUpdate(input)) {
        yield* db.onAfterCommit(authz.invalidateUserCache(afterDetail.user.id))
      }

      yield* audit
        .record('user', {
          action: 'user:update',
          resourceId: afterDetail.user.id,
          beforeSnapshot: {
            ...toAdminUser(beforeDetail),
            ...(revokedRoleBindings?.length && { revokedRoleBindings }),
          },
          afterSnapshot: toAdminUser(afterDetail),
        })
        .pipe(withAuditActor(actor))

      return yield* userWriteResult(actor, toAdminUser(afterDetail))
    }),
  )

  return after
})

export const assignUserRoles = Effect.fn('users.assignRoles')(function* (
  input: AssignUserRolesInput,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  // 读取目标、防提权校验与角色增删收口到同一事务，消除角色权限变更并发 TOCTOU 窗口
  const dto = yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, input.id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      yield* match(evaluateUserSelfMutation(actor, input.id, { kind: 'assign_roles' }))
        .with({ kind: 'allow' }, () => Effect.void)
        .with({ kind: 'deny' }, ({ why }) =>
          appError('FORBIDDEN', { action: 'user:write' }, { why }),
        )
        .exhaustive()
      const departmentId = input.departmentId ?? null
      const before = yield* loadManageableUser(actor, input.id, departmentId !== null)
      if (departmentId) {
        yield* assertDataScopeAccess(actor, 'user:write', {
          resourceLabel: '用户任职部门',
          departmentId,
        })
        if (input.addRoleIds.length) {
          yield* assertTargetDepartments(actor, [departmentId])
          if (!before.user.departmentIds.includes(departmentId)) {
            return yield* appError('UNPROCESSABLE_ENTITY', { reason: '只能向有效任职部门授权' })
          }
        }
      }
      yield* assertGrantableRoleIds(actor, input.addRoleIds, departmentId)
      // 同一角色可由多条独立依据授予。增删只动本部门手动授权，上限按去重后的完整角色集合计算。
      const manual = (role: UserDetails['authorityRoles'][number]) =>
        role.departmentId === departmentId && role.source === 'manual' && role.sourceId === 'manual'
      const bindings = before.authorityRoles
      const editable = new Set(bindings.filter(manual).map((role) => role.roleId))
      const added = [...new Set(input.addRoleIds)].filter((id) => !editable.has(id))
      const removed = [...new Set(input.removeRoleIds)].filter((id) => editable.has(id))
      const current = new Set(bindings.map(({ roleId }) => roleId))
      const next = new Set(added)
      for (const role of bindings) {
        if (manual(role) && removed.includes(role.roleId)) {
          if (departmentId) {
            yield* assertCanGrantRole(actor, role, 'user:write')
          }
        } else {
          next.add(role.roleId)
        }
      }
      if (added.length > 0 && next.size > MAX_ROLES_PER_USER) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: `每个用户最多分配 ${MAX_ROLES_PER_USER} 个角色`,
        })
      }
      yield* changeUserRolesRepo(input.id, added, removed, departmentId)
      const after = yield* requireUserDetailById(input.id)
      const nextDto = toAdminUser(after)
      yield* audit
        .record('user', {
          action: 'user:assign-roles',
          resourceId: nextDto.id,
          beforeSnapshot: {
            roleIds: [...current],
            departmentId,
            source: 'manual',
            manualRoleIds: [...editable],
          },
          afterSnapshot: {
            roleIds: [...next],
            departmentId,
            source: 'manual',
            manualRoleIds: [...editable.difference(new Set(removed)), ...added],
          },
        })
        .pipe(withAuditActor(actor))
      yield* db.onAfterCommit(authz.invalidateUserCache(nextDto.id))
      return yield* userWriteResult(actor, nextDto)
    }),
  )

  return dto
})

/** 管理员重置指定用户密码：同步撤销其全部会话并解除 / 设置强制改密标记 */
export const resetUserPassword = Effect.fn('users.resetPassword')(function* (
  input: ResetUserPasswordInput,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService
  const maybeInbox = yield* Effect.serviceOption(InboxService)

  yield* match(evaluateUserSelfMutation(requestActor, input.id, { kind: 'reset_password' }))
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'deny' }, ({ why }) => appError('FORBIDDEN', { action: 'user:write' }, { why }))
    .exhaustive()

  const passwordHash = yield* hashNewPassword(input.newPassword, 'newPassword')

  const targetUserId = yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, input.id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const detail = yield* loadManageableUser(actor, input.id)
      yield* assertLocallyManaged(detail.user)
      yield* updateUserPasswordRepo(input.id, passwordHash)
      const updated = yield* updateUserMustChangePasswordRepo(input.id, input.mustChangePassword)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      yield* revokeAccountSessions(detail.user.id)
      if (Option.isSome(maybeInbox)) {
        yield* maybeInbox.value.deliver({
          recipientId: detail.user.id,
          category: 'security',
          title: '账号密码已被管理员重置',
          content: input.mustChangePassword
            ? `管理员（${actor.name}）已重置您的登录密码，请使用新密码登录后尽快修改密码。`
            : `管理员（${actor.name}）已重置您的登录密码，如非本人申请请及时联系管理员核查账号安全。`,
          actionUrl: '/settings',
          meta: {
            operatorId: actor.id,
            operatorName: actor.name,
            mustChangePassword: input.mustChangePassword,
          },
        })
      }
      yield* audit
        .record('user', {
          action: 'user:reset-password',
          resourceId: detail.user.id,
          afterSnapshot: { mustChangePassword: input.mustChangePassword },
        })
        .pipe(withAuditActor(actor))
      return detail.user.id
    }),
  )

  return { id: targetUserId, reset: true as const }
})

/** 软删除指定用户：释放账号标识唯一索引、清空部门负责人引用并撤销全部会话 */
export const removeUser = Effect.fn('users.remove')(function* (id: string) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  yield* match(evaluateUserSelfMutation(requestActor, id, { kind: 'remove' }))
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'deny' }, ({ why }) => appError('FORBIDDEN', { action: 'user:write' }, { why }))
    .exhaustive()

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const detail = yield* loadManageableUser(actor, id)
      if (detail.user.isSuperAdmin) {
        return yield* appError(
          'FORBIDDEN',
          { action: 'user:write' },
          {
            why: '禁止删除超级管理员账号',
          },
        )
      }
      const identity = buildSoftDeletedIdentity(
        detail.user.email,
        detail.user.username,
        detail.user.id,
      )
      const deleted = yield* softDeleteUserRepo({
        userId: detail.user.id,
        deletedBy: actor.id,
        email: identity.email,
        username: identity.username,
      })
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      yield* clearDepartmentsLeadersRepo([detail.user.id])
      yield* revokeAccountSessions(detail.user.id)
      // 同步解除角色引用，避免软删除用户继续阻塞角色删除
      yield* deleteUserRolesRepo(detail.user.id)
      yield* audit
        .record('user', {
          action: 'user:delete',
          resourceId: detail.user.id,
          beforeSnapshot: toAdminUser(detail),
        })
        .pipe(withAuditActor(actor))
      return { id: detail.user.id, deleted: true as const }
    }),
  )
})

/** 批量启用 / 禁用用户，禁用时同事务撤销全部会话，提交后断开 SSE 连接。 */
export const batchUpdateUserStatus = Effect.fn('users.batchStatus')(function* (
  input: BatchUserStatusInput,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  // 字典序排序统一加锁顺序，避免并发批量操作交叉等待死锁
  const uniqueIds = [...new Set(input.ids.map((id) => id.toLowerCase()))].sort()
  if (input.status === 'disabled' && uniqueIds.includes(requestActor.id.toLowerCase())) {
    return yield* appError(
      'FORBIDDEN',
      { action: 'user:write' },
      {
        why: '禁止停用当前登录账号自身',
      },
    )
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const activeSuperAdminIds = yield* lockTargetUsersRepo(
        [requestActor.id, ...uniqueIds],
        input.status === 'disabled',
      )
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const details = yield* findUserDetailsByIdsRepo(uniqueIds)
      if (details.length !== uniqueIds.length) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      for (const detail of details) {
        yield* assertAccountAccess(actor, detail)
        if (input.status === 'active') {
          yield* assertLocallyManaged(detail.user)
        }
      }

      // 批量禁用包含启用超管时，先锁定全部启用超管并校验剩余数量，防止并发互禁把启用超管清零
      if (input.status === 'disabled' && details.some((detail) => detail.user.isSuperAdmin)) {
        yield* assertSuperAdminSurvivorGuard(
          details.map((detail) => detail.user.id),
          activeSuperAdminIds,
        )
      }
      const updatedIds = yield* updateUsersStatusRepo(uniqueIds, input.status, {
        allowSuperAdminTarget: actor.isSuperAdmin,
      })
      if (updatedIds.length !== uniqueIds.length) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      if (input.status === 'disabled') {
        yield* revokeAccountSessions(updatedIds)
      } else {
        yield* db.onAfterCommit(
          Effect.forEach(updatedIds, (id) => authz.invalidateUserCache(id), {
            concurrency: 5,
            discard: true,
          }),
        )
      }
      yield* audit
        .record('user', {
          action: 'user:batch-status',
          afterSnapshot: { ids: updatedIds, status: input.status },
        })
        .pipe(withAuditActor(actor))
      return { updatedCount: updatedIds.length }
    }),
  )
})

/** 批量软删除用户；任一目标为当前账号或超级管理员时整体拒绝，保证原子性 */
export const batchRemoveUsers = Effect.fn('users.batchRemove')(function* (
  input: BatchRemoveUsersInput,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  // 字典序排序统一加锁顺序，避免并发批量操作交叉等待死锁
  const uniqueIds = [...new Set(input.ids.map((id) => id.toLowerCase()))].sort()
  if (uniqueIds.includes(requestActor.id.toLowerCase())) {
    return yield* appError(
      'FORBIDDEN',
      { action: 'user:write' },
      {
        why: '禁止删除当前登录账号自身',
      },
    )
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, ...uniqueIds])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const details = yield* findUserDetailsByIdsRepo(uniqueIds)
      if (details.length !== uniqueIds.length) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      for (const detail of details) {
        yield* assertAccountAccess(actor, detail)
        if (detail.user.isSuperAdmin) {
          return yield* appError(
            'FORBIDDEN',
            { action: 'user:write' },
            {
              why: '禁止删除超级管理员账号',
            },
          )
        }
      }

      const deletedIds = yield* softDeleteUsersRepo(uniqueIds, actor.id)
      if (deletedIds.length !== uniqueIds.length) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      yield* clearDepartmentsLeadersRepo(deletedIds)
      yield* revokeAccountSessions(deletedIds)
      yield* deleteUsersRolesRepo(deletedIds)

      yield* audit
        .record('user', {
          action: 'user:batch-delete',
          afterSnapshot: { ids: deletedIds },
        })
        .pipe(withAuditActor(actor))
      return { deletedCount: deletedIds.length }
    }),
  )
})

/** 按数据范围校验用户可见性后查询活跃设备。 */
export const listUserSessions = Effect.fn('users.listSessions')(function* (userId: string) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const sessionStore = yield* SessionStoreService
  const found = yield* findUserScopeTargetByIdRepo(userId)
  if (!found) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  for (const departmentId of found.departmentIds.length ? found.departmentIds : [null]) {
    yield* assertDataScopeAccess(actor, 'user:read', {
      resourceLabel: '用户',
      departmentId,
      ownerId: found.id,
    })
  }
  const records = yield* sessionStore.listUserSessions(found.id)
  return {
    items: records.map(({ session }) => toOnlineSession(session, reqCtx?.sessionId ?? null)),
  }
})

/** 管理员强制踢出指定用户的单条在线会话，同事务记录审计与安全日志。 */
export const revokeUserSession = Effect.fn('users.revokeSession')(function* (
  input: UserSessionIdInput,
) {
  const requestActor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const sessionStore = yield* SessionStoreService
  const maybeLogDrain = yield* Effect.serviceOption(LogDrainService)
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

  if (reqCtx?.sessionId === input.sessionId) {
    return yield* appError(
      'FORBIDDEN',
      { action: 'user:write' },
      { why: '无法在此踢出当前登录会话，请使用左下角退出登录' },
    )
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, input.id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const detail = yield* loadManageableUser(actor, input.id)
      const target = yield* sessionStore.revokeSessionById(input.sessionId, detail.user.id)
      if (!target) {
        return yield* appError('NOT_FOUND', { resource: '在线会话' })
      }
      yield* audit
        .record('user', {
          action: 'user:revoke-session',
          resourceId: detail.user.id,
          beforeSnapshot: {
            sessionId: target.session.id,
            userId: detail.user.id,
            userName: detail.user.name,
            ipAddress: target.session.ipAddress,
            userAgent: target.session.userAgent,
          },
        })
        .pipe(withAuditActor(actor))
      const loginRow = yield* insertSessionRevokedLoginLogRepo({
        userId: detail.user.id,
        username: detail.user.username,
        userName: detail.user.name,
        departmentId: detail.user.departmentId,
        ipAddress: target.session.ipAddress,
        userAgent: target.session.userAgent,
        traceId: reqCtx?.traceId ?? 'system',
      })
      yield* db.onAfterCommit(authz.invalidateUserCache(detail.user.id))
      if (loginRow && Option.isSome(maybeLogDrain) && maybeLogDrain.value.enabled) {
        const logDrain = maybeLogDrain.value
        yield* db.onAfterCommit(
          Effect.suspend(() => logDrain.emit(toLoginSecurityLogEvent(loginRow, logDrain.source))),
        )
      }
      if (Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectSession(target.session.id))
      }
      return { id: target.session.id, revoked: true as const }
    }),
  )
})

/** 管理员强制下线指定用户的全部在线会话，按实际结果记录安全日志。 */
export const revokeAllUserSessions = Effect.fn('users.revokeAllSessions')(function* (
  userId: string,
) {
  const requestActor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const sessionStore = yield* SessionStoreService
  const maybeLogDrain = yield* Effect.serviceOption(LogDrainService)
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

  if (requestActor.id.toLowerCase() === userId.toLowerCase()) {
    return yield* appError(
      'FORBIDDEN',
      { action: 'user:write' },
      { why: '下线本人其他设备请使用个人安全设置或左下角退出登录' },
    )
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, userId])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const detail = yield* loadManageableUser(actor, userId)
      const revokedIds = yield* sessionStore.revokeUserSessions(detail.user.id)
      yield* audit
        .record('user', {
          action: 'user:revoke-all-sessions',
          resourceId: detail.user.id,
          afterSnapshot: { revokedCount: revokedIds.length },
        })
        .pipe(withAuditActor(actor))
      const loginRow =
        revokedIds.length > 0
          ? yield* insertSessionRevokedLoginLogRepo({
              userId: detail.user.id,
              username: detail.user.username,
              userName: detail.user.name,
              departmentId: detail.user.departmentId,
              ipAddress: reqCtx?.ipAddress ?? null,
              userAgent: reqCtx?.userAgent ?? null,
              traceId: reqCtx?.traceId ?? 'system',
            })
          : null
      yield* db.onAfterCommit(authz.invalidateUserCache(detail.user.id))
      if (loginRow && Option.isSome(maybeLogDrain) && maybeLogDrain.value.enabled) {
        const logDrain = maybeLogDrain.value
        yield* db.onAfterCommit(
          Effect.suspend(() => logDrain.emit(toLoginSecurityLogEvent(loginRow, logDrain.source))),
        )
      }
      if (Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectUser(detail.user.id))
      }
      return { userId: detail.user.id, revokedCount: revokedIds.length }
    }),
  )
})

const diagnosisPermissions = ['user:read', 'role:read', 'user:write'] as const

/** 只能诊断自己可管理的成员对可见记录的操作。不可见与不存在共用同一种错误。 */
export const diagnoseAccess = Effect.fn('users.diagnoseAccess')(function* (
  input: DiagnoseAccessInput,
) {
  const db = yield* DbService
  const caller = yield* CurrentActor
  const authz = yield* AuthzService
  const env = yield* EnvService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* beginAccessSnapshot
      const operator = yield* loadPrincipalFromDb(caller.id, true)
      if (
        !operator ||
        operator.isDisabled ||
        operator.mustChangePassword ||
        (!operator.twoFactorEnabled && requiresTwoFactor(operator, env))
      ) {
        return yield* appError('FORBIDDEN', { action: 'user:write' })
      }
      const permitted = yield* authz.evaluateAllowedActions(
        toAuthzPrincipalSlice(operator),
        GLOBAL_RESOURCE,
        diagnosisPermissions,
      )
      for (const action of diagnosisPermissions) {
        if (!permitted.includes(action)) {
          return yield* appError('FORBIDDEN', { action })
        }
      }
      const details = yield* findUserDetailsByIdsRepo([...new Set([input.id, input.targetUserId])])
      const subject = details.find((row) => row.user.id === input.id)
      const record = details.find((row) => row.user.id === input.targetUserId)
      if (!subject || !record) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      const target = { ownerId: record.user.id, departmentIds: record.user.departmentIds }
      for (const actor of [caller, operator]) {
        if (
          !(subject.user.departmentIds.length ? subject.user.departmentIds : [null]).every(
            (departmentId) =>
              canAccessRow(actor, diagnosisPermissions, { ownerId: subject.user.id, departmentId }),
          ) ||
          !canAccessRow(actor, 'user:read', target) ||
          !evaluateTargetUserAuthority(
            prepareGrantActor(actor),
            { ...subject.user, roles: subject.authorityRoles },
            'user:write',
          ).allowed
        ) {
          return yield* appError('NOT_FOUND', { resource: '用户' })
        }
      }

      const principal =
        subject.user.id === operator.id
          ? operator
          : yield* loadPrincipalFromDb(subject.user.id, true)
      if (!principal) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      const action = input.operation === 'read' ? 'user:read' : 'user:write'
      const result = (reason: DiagnoseAccessOutput['reason']): DiagnoseAccessOutput => ({
        allowed: reason === 'allowed',
        reason,
        isSuperAdmin: principal.isSuperAdmin,
        sources: explainScopeGrants(principal, action, target),
      })
      if (principal.isDisabled) {
        return result('disabled')
      }
      if (
        principal.mustChangePassword ||
        (!principal.twoFactorEnabled && requiresTwoFactor(principal, env))
      ) {
        return result('login_required')
      }
      const decision = yield* authz.evaluate({
        principal: toAuthzPrincipalSlice(principal),
        action,
        resource: GLOBAL_RESOURCE,
      })
      if (decision.errors.length) {
        return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '权限判定不可用' })
      }
      if (!decision.allowed) {
        return result('missing_permission')
      }
      if (input.operation !== 'read') {
        const mutation = evaluateUserSelfMutation(principal, record.user.id, {
          kind: 'update_status',
          nextStatus: input.operation === 'disable' ? 'disabled' : undefined,
        })
        if (mutation.kind === 'deny') {
          return result('business_rule')
        }
        if (
          !evaluateTargetUserAuthority(
            prepareGrantActor(principal),
            { ...record.user, roles: record.authorityRoles },
            action,
          ).allowed
        ) {
          return result('higher_authority')
        }
      }
      const covered =
        input.operation === 'read'
          ? canAccessRow(principal, action, target)
          : (record.user.departmentIds.length ? record.user.departmentIds : [null]).every(
              (departmentId) =>
                canAccessRow(principal, action, { ownerId: record.user.id, departmentId }),
            )
      return result(covered ? 'allowed' : 'out_of_scope')
    }),
  )
})
