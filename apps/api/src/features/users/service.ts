import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { InboxService } from '#infra/inbox.layer'
import {
  assertCanGrantRole,
  assertCanManageTargetUser,
  assertDataScopeAccess,
  type AuthenticatedUser,
} from '#shared/data-scope'
import { appError } from '#shared/errors'
import { hashPasswordEffect } from '#shared/password'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { resolveDataScope, type DataScopePlan } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import {
  buildOffsetPage,
  type AssignUserRolesInput,
  type BatchRemoveUsersInput,
  type BatchUserStatusInput,
  type CreateUserInput,
  type ListUsersInput,
  type ResetUserPasswordInput,
  type UpdateUserInput,
} from '@verluma/contract'

import {
  buildSoftDeletedIdentity,
  canManageUnassignedDepartmentUser,
  evaluateSuperAdminDisableGuard,
  evaluateUserSelfMutation,
  groupRoleBindingsByUser,
  shouldInvalidateAuthzCacheOnUserUpdate,
  toAdminUser,
} from './logic.ts'
import { prepareUserProvisioning } from './provisioning.ts'
import {
  clearDepartmentsLeadersRepo,
  createUserRepo,
  deleteUserRolesRepo,
  deleteUserSessionsRepo,
  deleteUserTwoFactorVerificationsRepo,
  deleteUsersRolesRepo,
  deleteUsersSessionsRepo,
  lockReferencedDepartments,
  findRolesByIdsRepo,
  findUserDetailByIdRepo,
  findUserDetailsByIdsRepo,
  listUsersRepo,
  lockTargetUsersRepo,
  replaceUserRolesRepo,
  softDeleteUserRepo,
  softDeleteUsersRepo,
  updateUserMustChangePasswordRepo,
  updateUserPasswordRepo,
  updateUserRepo,
  updateUsersStatusRepo,
  proposalUserRepo,
  visibleProposalUsersRepo,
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
    yield* assertCanGrantRole(
      actor,
      {
        dataScope: role.dataScope,
        permissions: role.permissions,
        customDepartmentIds: role.customDepartmentIds,
        targetDepartmentId,
      },
      'user:write',
    )
  }
})

/** 加载目标用户并统一完成 404、双向防越级与行级数据范围守卫 */
const loadManageableUser = Effect.fnUntraced(function* (actor: AuthenticatedUser, userId: string) {
  const [detail] = yield* findUserDetailsByIdsRepo([userId])
  if (!detail) {
    return yield* appError('NOT_FOUND', { resource: '用户' })
  }
  yield* assertCanManageTargetUser(
    actor,
    {
      id: detail.user.id,
      isSuperAdmin: detail.user.isSuperAdmin,
      departmentId: detail.user.departmentId,
      roles: detail.authorityRoles,
    },
    'user:write',
  )
  yield* assertDataScopeAccess(actor, {
    resourceLabel: '用户',
    departmentId: detail.user.departmentId,
    ownerId: detail.user.id,
  })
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

/** 校验目标部门（含清空为无部门）是否在操作者可管辖的数据范围内 */
const assertTargetDepartmentAccessible = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  departmentId: string | null | undefined,
  resourceLabel: string,
) {
  if (!departmentId) {
    if (!canManageUnassignedDepartmentUser(actor)) {
      return yield* appError('DATA_SCOPE_DENIED', { resource: '无归属部门用户' })
    }
    return
  }
  const [dept] = yield* lockReferencedDepartments([departmentId])
  if (!dept) {
    return yield* appError('NOT_FOUND', { resource: '组织部门' })
  }
  yield* assertDataScopeAccess(actor, { resourceLabel, departmentId })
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

export const listUsers = Effect.fn('users.list')(function* (input: ListUsersInput) {
  const actor = yield* CurrentActor
  const { rows, roleBindings, total } = yield* listUsersRepo(input, resolveDataScope(actor))
  const bindingsByUser = groupRoleBindingsByUser(roleBindings)

  return buildOffsetPage({
    items: rows.map((entry) =>
      toAdminUser({
        user: entry.user,
        departmentCode: entry.departmentCode,
        departmentName: entry.departmentName,
        roleBindings: bindingsByUser.get(entry.user.id) ?? [],
      }),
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
  yield* assertDataScopeAccess(actor, {
    resourceLabel: '用户',
    departmentId: found.user.departmentId,
    ownerId: found.user.id,
  })
  return toAdminUser(found)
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
      yield* assertTargetDepartmentAccessible(actor, input.departmentId, '用户所属部门')
      yield* assertGrantableRoleIds(actor, input.roleIds, input.departmentId ?? null)
      const createdId = yield* createUserRepo(input, provisioning)
      const detail = yield* requireUserDetailById(createdId)
      const dto = toAdminUser(detail)
      yield* audit.record('user', { action: 'user:create', resourceId: dto.id, afterSnapshot: dto })
      return dto
    }),
  )
})

export const updateUser = Effect.fn('users.update')(function* (input: UpdateUserInput) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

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
      const beforeDetail = yield* loadManageableUser(actor, input.id)
      if (input.departmentId !== undefined) {
        yield* assertTargetDepartmentAccessible(actor, input.departmentId, '用户目标部门')
        // 持有 DEPT_AND_CHILDREN 角色的用户（含操作者自身）调动部门后会按新部门重新展开子树：
        // 禁止将其调入仅经由 CUSTOM 可见的部门，阻断“先在子树内赋权再换部门”与“自我调入 CUSTOM 部门”两条提权链。
        if (input.departmentId !== beforeDetail.user.departmentId) {
          for (const role of beforeDetail.authorityRoles) {
            if (role.dataScope === 'DEPT_AND_CHILDREN') {
              yield* assertCanGrantRole(
                actor,
                {
                  dataScope: role.dataScope,
                  permissions: role.permissions,
                  customDepartmentIds: role.customDepartmentIds,
                  targetDepartmentId: input.departmentId,
                },
                'user:write',
              )
            }
          }
        }
      }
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

      // 停用账号时同事务撤销该用户全部活跃会话与挂起的两步验证令牌，确保立即下线
      if (input.status === 'disabled') {
        yield* deleteUserSessionsRepo(input.id)
        yield* deleteUserTwoFactorVerificationsRepo([input.id])
      }

      yield* audit.record('user', {
        action: 'user:update',
        resourceId: afterDetail.user.id,
        beforeSnapshot: toAdminUser(beforeDetail),
        afterSnapshot: toAdminUser(afterDetail),
      })

      if (shouldInvalidateAuthzCacheOnUserUpdate(input)) {
        yield* db.onAfterCommit(authz.invalidateUserCache(afterDetail.user.id).pipe(Effect.ignore))
      }
      if (input.status === 'disabled' && Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectUser(afterDetail.user.id))
      }

      return afterDetail
    }),
  )

  return toAdminUser(after)
})

export const assignUserRoles = Effect.fn('users.assignRoles')(function* (
  input: AssignUserRolesInput,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService

  // 读取目标、防提权校验与角色替换收口到同一事务，消除角色权限变更并发 TOCTOU 窗口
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
      const before = yield* loadManageableUser(actor, input.id)
      yield* assertGrantableRoleIds(actor, input.roleIds, before.user.departmentId)
      yield* replaceUserRolesRepo(input.id, input.roleIds)
      const after = yield* requireUserDetailById(input.id)
      const nextDto = toAdminUser(after)
      yield* audit.record('user', {
        action: 'user:assign-roles',
        resourceId: nextDto.id,
        beforeSnapshot: { roleIds: before.authorityRoles.map((r) => r.roleId) },
        afterSnapshot: { roleIds: nextDto.roleIds },
      })
      yield* db.onAfterCommit(authz.invalidateUserCache(nextDto.id).pipe(Effect.ignore))
      return nextDto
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
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)
  const maybeInbox = yield* Effect.serviceOption(InboxService)

  yield* match(evaluateUserSelfMutation(requestActor, input.id, { kind: 'reset_password' }))
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'deny' }, ({ why }) => appError('FORBIDDEN', { action: 'user:write' }, { why }))
    .exhaustive()

  const passwordHash = yield* hashPasswordEffect(input.newPassword)

  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, input.id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const detail = yield* loadManageableUser(actor, input.id)
      yield* updateUserPasswordRepo(input.id, passwordHash)
      const updated = yield* updateUserMustChangePasswordRepo(input.id, input.mustChangePassword)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '用户' })
      }
      yield* deleteUserSessionsRepo(detail.user.id)
      yield* deleteUserTwoFactorVerificationsRepo([detail.user.id])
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
      yield* audit.record('user', {
        action: 'user:reset-password',
        resourceId: detail.user.id,
        afterSnapshot: { mustChangePassword: input.mustChangePassword },
      })
      yield* db.onAfterCommit(authz.invalidateUserCache(detail.user.id).pipe(Effect.ignore))
      if (Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectUser(detail.user.id))
      }
      return { id: detail.user.id, reset: true as const }
    }),
  )
})

/** 软删除指定用户：释放账号标识唯一索引、清空部门负责人引用并撤销全部会话 */
export const removeUser = Effect.fn('users.remove')(function* (id: string) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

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
      yield* deleteUserSessionsRepo(detail.user.id)
      yield* deleteUserTwoFactorVerificationsRepo([detail.user.id])
      // 同步解除角色引用，避免软删除用户继续阻塞角色删除
      yield* deleteUserRolesRepo(detail.user.id)
      yield* audit.record('user', {
        action: 'user:delete',
        resourceId: detail.user.id,
        beforeSnapshot: toAdminUser(detail),
      })
      yield* db.onAfterCommit(authz.invalidateUserCache(detail.user.id).pipe(Effect.ignore))
      if (Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectUser(detail.user.id))
      }
      return { id: detail.user.id, deleted: true as const }
    }),
  )
})

/** 批量启用 / 禁用用户；禁用时同事务撤销其全部会话并断开 SSE 连接 */
export const batchUpdateUserStatus = Effect.fn('users.batchStatus')(function* (
  input: BatchUserStatusInput,
) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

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
        yield* assertCanManageTargetUser(
          actor,
          {
            id: detail.user.id,
            isSuperAdmin: detail.user.isSuperAdmin,
            departmentId: detail.user.departmentId,
            roles: detail.authorityRoles,
          },
          'user:write',
        )
        yield* assertDataScopeAccess(actor, {
          resourceLabel: '用户',
          departmentId: detail.user.departmentId,
          ownerId: detail.user.id,
        })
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
        yield* deleteUsersSessionsRepo(updatedIds)
        yield* deleteUserTwoFactorVerificationsRepo(updatedIds)
      }
      yield* audit.record('user', {
        action: 'user:batch-status',
        afterSnapshot: { ids: updatedIds, status: input.status },
      })
      yield* db.onAfterCommit(
        Effect.forEach(
          updatedIds,
          (userId) => authz.invalidateUserCache(userId).pipe(Effect.ignore),
          { concurrency: 5 },
        ).pipe(Effect.asVoid),
      )
      if (input.status === 'disabled' && Option.isSome(maybeSseHub)) {
        const sseHub = maybeSseHub.value
        yield* db.onAfterCommit(
          Effect.forEach(updatedIds, (userId) => sseHub.disconnectUser(userId), {
            concurrency: 5,
          }).pipe(Effect.asVoid),
        )
      }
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
  const authz = yield* AuthzService
  const audit = yield* AuditService
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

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
        yield* assertCanManageTargetUser(
          actor,
          {
            id: detail.user.id,
            isSuperAdmin: detail.user.isSuperAdmin,
            departmentId: detail.user.departmentId,
            roles: detail.authorityRoles,
          },
          'user:write',
        )
        yield* assertDataScopeAccess(actor, {
          resourceLabel: '用户',
          departmentId: detail.user.departmentId,
          ownerId: detail.user.id,
        })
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
      // 每个 inArray 仅 1 条 SQL：清负责人引用、撤销会话、清理挂起 2FA 令牌、解除角色绑定
      yield* clearDepartmentsLeadersRepo(deletedIds)
      yield* deleteUsersSessionsRepo(deletedIds)
      yield* deleteUserTwoFactorVerificationsRepo(deletedIds)
      yield* deleteUsersRolesRepo(deletedIds)

      yield* audit.record('user', {
        action: 'user:batch-delete',
        afterSnapshot: { ids: deletedIds },
      })
      yield* db.onAfterCommit(
        Effect.forEach(
          deletedIds,
          (userId) => authz.invalidateUserCache(userId).pipe(Effect.ignore),
          { concurrency: 5 },
        ).pipe(Effect.asVoid),
      )
      if (Option.isSome(maybeSseHub)) {
        const sseHub = maybeSseHub.value
        yield* db.onAfterCommit(
          Effect.forEach(deletedIds, (userId) => sseHub.disconnectUser(userId), {
            concurrency: 5,
          }).pipe(Effect.asVoid),
        )
      }
      return { deletedCount: deletedIds.length }
    }),
  )
})

export const getUserForAiProposal = Effect.fn('users.getUserForAiProposal')(function* (
  id: string,
  lock: boolean,
) {
  const actor = yield* CurrentActor
  return yield* proposalUserRepo(id, resolveDataScope(actor), lock)
})

export const listVisibleUserIdsForAiAudit = Effect.fn('users.listVisibleUserIdsForAiAudit')(
  function* (ids: readonly string[], scope: DataScopePlan) {
    const rows = yield* visibleProposalUsersRepo(ids, scope)
    const visibleIds: ReadonlySet<string> = new Set(rows.map(({ id }) => id))
    return visibleIds
  },
)
