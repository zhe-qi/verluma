import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { InboxService } from '#infra/inbox.layer'
import { LogDrainService } from '#infra/log-drain.layer'
import { toLoginSecurityLogEvent } from '#infra/security-log-event'
import { SessionStoreService } from '#infra/session-store'
import {
  assertCanGrantRole,
  assertCanManageTargetUser,
  assertDataScopeAccess,
  type AuthenticatedUser,
} from '#shared/data-scope'
import { appError } from '#shared/errors'
import { hashPasswordEffect } from '#shared/password'
import { reauthorizeLockedActor } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import {
  buildOffsetPage,
  MAX_ROLES_PER_USER,
  type AssignUserRolesInput,
  type BatchRemoveUsersInput,
  type BatchUserStatusInput,
  type CreateUserInput,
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
  toAdminUser,
} from './logic.ts'
import { prepareUserProvisioning } from './provisioning.ts'
import {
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
      yield* audit.record('user', {
        action: 'user:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      return dto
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

      if (input.status === 'disabled') {
        yield* revokeAccountSessions(afterDetail.user.id)
      } else if (shouldInvalidateAuthzCacheOnUserUpdate(input)) {
        yield* db.onAfterCommit(authz.invalidateUserCache(afterDetail.user.id))
      }

      yield* audit.record('user', {
        action: 'user:update',
        resourceId: afterDetail.user.id,
        beforeSnapshot: toAdminUser(beforeDetail),
        afterSnapshot: toAdminUser(afterDetail),
      })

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
      const before = yield* loadManageableUser(actor, input.id)
      yield* assertGrantableRoleIds(actor, input.addRoleIds, before.user.departmentId)
      // 以锁定后的管理态绑定计算变化，保留停用角色及其他管理员新增的角色。
      const current = new Set(before.authorityRoles.map((role) => role.roleId))
      const added = [...new Set(input.addRoleIds)].filter((id) => !current.has(id))
      const removed = [...new Set(input.removeRoleIds)].filter((id) => current.has(id))
      const next = current.difference(new Set(removed)).union(new Set(added))
      if (added.length > 0 && next.size > MAX_ROLES_PER_USER) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: `每个用户最多分配 ${MAX_ROLES_PER_USER} 个角色`,
        })
      }
      yield* changeUserRolesRepo(input.id, added, removed)
      const after = yield* requireUserDetailById(input.id)
      const nextDto = toAdminUser(after)
      yield* audit.record('user', {
        action: 'user:assign-roles',
        resourceId: nextDto.id,
        beforeSnapshot: { roleIds: [...current] },
        afterSnapshot: { roleIds: [...next] },
      })
      yield* db.onAfterCommit(authz.invalidateUserCache(nextDto.id))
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
  const audit = yield* AuditService
  const maybeInbox = yield* Effect.serviceOption(InboxService)

  yield* match(evaluateUserSelfMutation(requestActor, input.id, { kind: 'reset_password' }))
    .with({ kind: 'allow' }, () => Effect.void)
    .with({ kind: 'deny' }, ({ why }) => appError('FORBIDDEN', { action: 'user:write' }, { why }))
    .exhaustive()

  const passwordHash = yield* hashPasswordEffect(input.newPassword)

  const targetUserId = yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockTargetUsersRepo([requestActor.id, input.id])
      const actor = yield* reauthorizeLockedActor(requestActor.id, 'user:write')
      const detail = yield* loadManageableUser(actor, input.id)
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
      yield* audit.record('user', {
        action: 'user:reset-password',
        resourceId: detail.user.id,
        afterSnapshot: { mustChangePassword: input.mustChangePassword },
      })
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
      yield* audit.record('user', {
        action: 'user:delete',
        resourceId: detail.user.id,
        beforeSnapshot: toAdminUser(detail),
      })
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
        yield* revokeAccountSessions(updatedIds)
      } else {
        yield* db.onAfterCommit(
          Effect.forEach(updatedIds, (id) => authz.invalidateUserCache(id), {
            concurrency: 5,
            discard: true,
          }),
        )
      }
      yield* audit.record('user', {
        action: 'user:batch-status',
        afterSnapshot: { ids: updatedIds, status: input.status },
      })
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
      yield* clearDepartmentsLeadersRepo(deletedIds)
      yield* revokeAccountSessions(deletedIds)
      yield* deleteUsersRolesRepo(deletedIds)

      yield* audit.record('user', {
        action: 'user:batch-delete',
        afterSnapshot: { ids: deletedIds },
      })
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
  yield* assertDataScopeAccess(actor, {
    resourceLabel: '用户',
    departmentId: found.departmentId,
    ownerId: found.id,
  })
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
      yield* audit.record('user', {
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
      yield* audit.record('user', {
        action: 'user:revoke-all-sessions',
        resourceId: detail.user.id,
        afterSnapshot: { revokedCount: revokedIds.length },
      })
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
