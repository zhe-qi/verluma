import { match } from 'ts-pattern'

import { avatarKey } from '#shared/avatar'
import { createRowMapper } from '#shared/row-types'
import {
  AdminUserSchema,
  type AdminUser,
  type DataScopeType,
  type RecordStatus,
  type UpdateUserInput,
} from '@verluma/contract'

/**
 * 管理端用户本体字段白名单投影：`departmentName` / 角色绑定由壳层拼装，故从 Schema 中 `Omit` 掉；
 * 时间列转 ISO 8601 字符串，避免逐字段手抄契约 DTO 造成漂移。
 */
const mapAdminUserBase = createRowMapper(
  AdminUserSchema.omit({
    avatarUrl: true,
    departmentCode: true,
    departmentName: true,
    roleIds: true,
    roleBindings: true,
    roleBindingsHidden: true,
    roleCodes: true,
  }),
  ['createdAt', 'updatedAt'],
)

/** 用户角色绑定：单点定义，供入站端口与分组函数共用。 */
export type UserRoleBinding = Omit<AdminUser['roleBindings'][number], 'createdAt'> & {
  readonly createdAt: Temporal.Instant
}

/**
 * 管理端用户读模型的核心输入：repo 行 + 部门名 + 角色绑定。
 * 该接口是函数核心对外声明的「入站端口」，刻意不依赖 Drizzle 行类型与 Effect，保证可纯单测。
 */
export interface AdminUserSource {
  readonly user: Parameters<typeof mapAdminUserBase>[0] & { readonly image?: string | null }
  readonly departmentCode: AdminUser['departmentCode']
  readonly departmentName: AdminUser['departmentName']
  readonly roleBindings: readonly UserRoleBinding[]
}

/** 保留每份授权依据，角色索引按角色去重。 */
export function summarizeRoles(bindings: AdminUser['roleBindings']) {
  const roles = new Map(bindings.map(({ roleId, roleCode }) => [roleId, roleCode]))
  return { roleBindings: bindings, roleIds: [...roles.keys()], roleCodes: [...roles.values()] }
}

/**
 * 纯函数核心：把 repo 行 + 部门名 + 角色绑定投影为契约 `AdminUser`。
 * 时间列统一在此转 ISO 8601 字符串，壳层不再重复手写映射。
 */
export function toAdminUser(source: AdminUserSource): AdminUser {
  const key = source.user.status === 'active' && avatarKey(source.user.id, source.user.image)
  return {
    ...mapAdminUserBase(source.user),
    ...(key && { avatarUrl: '/api/' + key }),
    departmentCode: source.departmentCode,
    departmentName: source.departmentName,
    ...summarizeRoles(
      source.roleBindings.map(
        ({ roleId, roleCode, departmentId, source, sourceId, createdAt }) => ({
          roleId,
          roleCode,
          departmentId,
          source,
          sourceId,
          createdAt: createdAt.toString(),
        }),
      ),
    ),
  }
}

/**
 * 纯函数核心：把列表查询带回的角色绑定按用户分组，替代壳层的 Map 累加样板。
 * 保持查询返回顺序，同一用户的角色顺序即 SQL 的稳定排序结果。
 */
export function groupRoleBindingsByUser(
  bindings: ReadonlyArray<{ readonly userId: string } & UserRoleBinding>,
): ReadonlyMap<string, ReadonlyArray<UserRoleBinding>> {
  const grouped = new Map<string, Array<UserRoleBinding>>()
  for (const binding of bindings) {
    const roles = grouped.get(binding.userId) ?? []
    roles.push(binding)
    grouped.set(binding.userId, roles)
  }
  return grouped
}

/** 针对用户自身账号的敏感变更意图（用于防止自锁或非超管自助提权） */
export type UserSelfMutationIntent =
  | { readonly kind: 'update_status'; readonly nextStatus: RecordStatus | undefined }
  | { readonly kind: 'assign_roles' }
  | { readonly kind: 'reset_password' }
  | { readonly kind: 'remove' }

export type UserSelfMutationDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly why: string }

/**
 * 纯函数核心：判定操作者是否允许对目标用户执行敏感变更。
 * - 任何账号（含超管）均禁止停用、删除或重置当前登录账号自身，防止系统唯一超管自锁；
 * - 非超级管理员禁止修改当前登录账号自身的角色绑定。
 */
export function evaluateUserSelfMutation(
  actor: Pick<AdminUser, 'id' | 'isSuperAdmin'>,
  targetUserId: string,
  intent: UserSelfMutationIntent,
): UserSelfMutationDecision {
  if (actor.id.toLowerCase() !== targetUserId.toLowerCase()) {
    return { kind: 'allow' }
  }
  return match(intent)
    .with({ kind: 'update_status', nextStatus: 'disabled' }, () => ({
      kind: 'deny' as const,
      why: '禁止停用当前登录账号自身',
    }))
    .with({ kind: 'update_status' }, () => ({ kind: 'allow' as const }))
    .with({ kind: 'assign_roles' }, () =>
      actor.isSuperAdmin
        ? { kind: 'allow' as const }
        : { kind: 'deny' as const, why: '禁止修改当前登录账号自身的角色绑定' },
    )
    .with({ kind: 'reset_password' }, () => ({
      kind: 'deny' as const,
      why: '修改本人密码请使用个人密码修改入口',
    }))
    .with({ kind: 'remove' }, () => ({
      kind: 'deny' as const,
      why: '禁止删除当前登录账号自身',
    }))
    .exhaustive()
}

/**
 * 纯函数核心：生成软删除后用于释放唯一索引的账号标识。
 * 邮箱追加 `.deleted.<id 尾段>`、用户名追加 `__del_<id 尾段>`，使同名账号可重新创建。
 * UUIDv7 前缀是毫秒级时间戳（65.5 秒内完全相同），必须取随机尾段才能保证并发删除不碰撞。
 */
export function buildSoftDeletedIdentity(
  email: string | null,
  username: string,
  id: string,
): { readonly email: string | null; readonly username: string } {
  const suffix = id.slice(-12)
  return {
    email: email === null ? null : `${email}.deleted.${suffix}`,
    username: `${username}__del_${suffix}`,
  }
}

/**
 * 纯函数核心：无归属部门用户仅超级管理员或 `ALL` 数据范围操作者可创建或移出部门。
 */
export function canManageUnassignedDepartmentUser(actor: {
  readonly isSuperAdmin: boolean
  readonly dataScope: DataScopeType | 'NONE'
}): boolean {
  return actor.isSuperAdmin || actor.dataScope === 'ALL'
}

/** 超管禁用守卫入参：当前启用超管集合与本次将被禁用的目标集合 */
export interface SuperAdminDisableGuardInput {
  readonly activeSuperAdminIds: readonly string[]
  readonly disablingUserIds: readonly string[]
}

export type SuperAdminDisableGuardDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly why: string }

/**
 * 纯函数核心：判定本次禁用操作后是否仍至少保留一名启用状态的超级管理员。
 * - 仅当本次禁用目标中确有当前启用超管时才会扣减；禁用非超管或已禁用超管不改变启用超管数；
 * - 若扣减后归零，则拒绝操作，避免双超管并发互禁把系统管理入口彻底锁死。
 */
export function evaluateSuperAdminDisableGuard(
  input: SuperAdminDisableGuardInput,
): SuperAdminDisableGuardDecision {
  const activeSuperAdminIds = new Set(input.activeSuperAdminIds.map((id) => id.toLowerCase()))
  const uniqueDisablingIds = new Set(input.disablingUserIds.map((id) => id.toLowerCase()))
  let removedCount = 0
  for (const id of uniqueDisablingIds) {
    if (activeSuperAdminIds.has(id)) {
      removedCount += 1
    }
  }
  if (removedCount === 0) {
    return { kind: 'allow' }
  }
  if (activeSuperAdminIds.size - removedCount >= 1) {
    return { kind: 'allow' }
  }
  return {
    kind: 'deny',
    why: '禁止停用最后一名启用状态的超级管理员，否则系统将失去全部管理入口',
  }
}

/**
 * 纯函数核心：判定本次用户更新是否影响权限主体切片，从而需要在事务提交后失效权限缓存。
 * 邮箱虽不直接参与数据范围计算，但会写入 WideEvent 与审计快照，且权限主体缓存需同步刷新展示字段。
 */
export function shouldInvalidateAuthzCacheOnUserUpdate(
  input: Pick<
    UpdateUserInput,
    | 'status'
    | 'departmentId'
    | 'addDepartmentIds'
    | 'removeDepartmentIds'
    | 'name'
    | 'email'
    | 'username'
  >,
): boolean {
  return (
    input.status !== undefined ||
    input.departmentId !== undefined ||
    input.addDepartmentIds !== undefined ||
    input.removeDepartmentIds !== undefined ||
    input.username !== undefined ||
    input.name !== undefined ||
    input.email !== undefined
  )
}
