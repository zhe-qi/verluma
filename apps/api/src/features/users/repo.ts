import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getColumns,
  inArray,
  isNull,
  like,
  or,
  sql,
} from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import {
  userDepartmentFilter,
  projectMembership,
  userDepartmentId,
  userDepartment,
  setUserDepartment,
  loadRoleDepartmentIds,
} from '#shared/scope-strategy'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import {
  USER_PATCH_FIELDS,
  pickProvidedPatch,
  type CreateUserInput,
  type ListUsersInput,
  type RecordStatus,
  type UpdateUserInput,
} from '@verluma/contract'
import { dateToInstant, instantToDate } from '@verluma/db/columns'
import {
  accounts,
  loginLogs,
  roles,
  userRoles,
  users,
  verifications,
  toDomainUser,
} from '@verluma/db/schema'

import type { prepareUserProvisioning } from './provisioning.ts'

export { lockReferencedDepartments, clearDepartmentsLeadersRepo } from '#shared/scope-strategy'

const USER_SORT_COLUMNS = {
  name: users.name,
  email: users.email,
  updatedAt: users.updatedAt,
  createdAt: users.createdAt,
} as const

/**
 * 按角色筛选用户的 `EXISTS` 半连接谓词：一人绑定多角色时主行仍只出现一次，
 * 分页 `COUNT(*)` 与当页数据都不会被 `user_roles` 关联放大。
 * 角色口径与列表装配角色时完全一致：关联表命中且角色未软删除、处于启用状态。
 */
const hasActiveRoleFilter = (roleId: string) =>
  exists(
    sql`(select 1
         from ${userRoles}
         inner join ${roles} on ${roles.id} = ${userRoles.roleId}
         where ${userRoles.userId} = ${users.id}
           and ${userRoles.roleId} = ${roleId}
           and ${roles.status} = 'active'
           and ${roles.deletedAt} is null)`,
  )

const loadUserRoleSummaries = Effect.fnUntraced(function* (userIds: string[]) {
  if (userIds.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        userId: userRoles.userId,
        roleId: roles.id,
        roleCode: roles.code,
      })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(
        and(
          inArray(userRoles.userId, userIds),
          eq(roles.status, 'active'),
          isNull(roles.deletedAt),
        ),
      ),
  )
})

export const listUsersRepo = Effect.fnUntraced(function* (
  input: ListUsersInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: userDepartmentId,
    ownerIdCol: users.id,
  })

  const whereClause = and(
    scopeFilter,
    isNull(users.deletedAt),
    userDepartmentFilter(input.departmentId, input.excludeDepartmentId),
    input.status ? eq(users.status, input.status) : undefined,
    input.roleId ? hasActiveRoleFilter(input.roleId) : undefined,
    keywordFilter(input.keyword, [users.name, users.email, users.username]),
  )
  const orderCol = USER_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const rawEntries = yield* db.use((d) =>
    d
      .select({
        user: users,
        department: userDepartment,
        departmentId: userDepartmentId,
        totalCount: windowTotalCountSql(),
      })
      .from(users)
      .where(whereClause)
      .orderBy(orderExpr, asc(users.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  const { rows, total } = yield* resolveWindowPage(
    rawEntries.map((entry) => ({
      row: {
        user: { ...toDomainUser(entry.user), departmentId: entry.departmentId },
        departmentCode: entry.department?.code ?? null,
        departmentName: entry.department?.name ?? null,
      },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) => d.select({ total: count() }).from(users).where(whereClause))
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )

  const roleBindings = yield* loadUserRoleSummaries(rows.map((row) => row.user.id))
  return { rows, roleBindings, total }
})

/** 装载指定用户的全部未软删角色绑定（含暂禁角色），仅对 `CUSTOM` 角色补齐自定义部门集合 */
const loadUserRoleBindingsRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return []
  }
  const bindings = yield* db.use((d) =>
    d
      .select({
        userId: userRoles.userId,
        roleId: roles.id,
        roleCode: roles.code,
        status: roles.status,
        dataScope: roles.dataScope,
        permissions: roles.permissions,
      })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(and(inArray(userRoles.userId, [...userIds]), isNull(roles.deletedAt))),
  )
  const customRoleIds = bindings
    .filter((binding) => binding.dataScope === 'CUSTOM')
    .map((binding) => binding.roleId)
  const departmentIdsByRole = yield* loadRoleDepartmentIds(customRoleIds)
  return bindings.map((binding) => ({
    ...binding,
    customDepartmentIds: departmentIdsByRole.get(binding.roleId) ?? [],
  }))
})

const selectUserDetails = Effect.fnUntraced(function* (
  ids: readonly string[],
  scope?: DataScopePlan,
) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  const scopeFilter =
    scope &&
    toScopeSql(scope, {
      departmentIdCol: userDepartmentId,
      ownerIdCol: users.id,
    })
  return yield* db.use((d) =>
    d
      .select({
        user: users,
        department: userDepartment,
        departmentId: userDepartmentId,
      })
      .from(users)
      .where(and(inArray(users.id, [...new Set(ids)]), isNull(users.deletedAt), scopeFilter)),
  )
})

const findUserDetailsForReadRepo = Effect.fnUntraced(function* (
  ids: readonly string[],
  scope?: DataScopePlan,
) {
  const rows = yield* selectUserDetails(ids, scope)
  const summaries = yield* loadUserRoleSummaries(rows.map(({ user }) => user.id))
  const summariesByUser = Map.groupBy(summaries, ({ userId }) => userId)
  return rows.map((row) => ({
    ...row,
    user: { ...toDomainUser(row.user), departmentId: row.departmentId },
    departmentName: row.department?.name ?? null,
    departmentCode: row.department?.code ?? null,
    roleBindings: summariesByUser.get(row.user.id) ?? [],
  }))
})

export const findUserDetailByIdRepo = Effect.fnUntraced(function* (id: string) {
  const [found] = yield* findUserDetailsForReadRepo([id])
  return found ?? null
})

/** 轻量查询单个未软删用户的主键与所属部门（用于在线会话列表数据范围校验，避免多余角色联表查询） */
export const findUserScopeTargetByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: users.id, departmentId: userDepartmentId })
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .limit(1),
  )
  return row ?? null
})

/**
 * 批量装载目标用户及其角色绑定（单次角色查询同时服务管理态校验与 DTO 展示）：
 * - `authorityRoles` 包含全部未软删角色（启用 + 暂禁），用于防越级、部门调动守卫与角色替换前审计快照；
 * - `roleBindings` 仅保留启用角色，用于 `AdminUser` 响应 DTO 展示。
 */
export const findUserDetailsByIdsRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  const rows = yield* selectUserDetails(ids)
  const allBindings = yield* loadUserRoleBindingsRepo(rows.map(({ user }) => user.id))
  const bindingsByUser = Map.groupBy(allBindings, (binding) => binding.userId)
  return rows.map((row) => {
    const authorityRoles = bindingsByUser.get(row.user.id) ?? []
    return {
      ...row,
      user: { ...toDomainUser(row.user), departmentId: row.departmentId },
      departmentName: row.department?.name ?? null,
      departmentCode: row.department?.code ?? null,
      authorityRoles,
      roleBindings: authorityRoles.filter((binding) => binding.status === 'active'),
    }
  })
})

/** 由外层 `service.ts` 统一持有事务边界，repo 内不重开嵌套 `SAVEPOINT` */
export const createUserRepo = Effect.fnUntraced(function* (
  input: CreateUserInput,
  provisioning: Effect.Success<ReturnType<typeof prepareUserProvisioning>>,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const createdRows = yield* db.use((d) =>
    d
      .insert(users)
      .values({
        ...provisioning.user,
        name: input.name,
        status: input.status,
        createdAt: instantToDate(now),
        updatedAt: instantToDate(now),
      })
      .returning(),
  )
  const created = yield* requireReturningRow(createdRows, '用户')
  const userId = created.id
  if (input.departmentId) {
    yield* setUserDepartment(userId, input.departmentId)
  }
  // 同事务写入凭据登录账号，密码哈希已在进入事务前用异步 scrypt 计算完成
  yield* db.use((d) =>
    d.insert(accounts).values({
      accountId: userId,
      ...provisioning.credential,
      userId,
      createdAt: instantToDate(now),
      updatedAt: instantToDate(now),
    }),
  )
  if (input.roleIds.length > 0) {
    yield* db.use((d) =>
      d
        .insert(userRoles)
        .values(input.roleIds.map((roleId) => ({ userId, roleId, createdAt: now })))
        .onConflictDoNothing(),
    )
  }
  return userId
})

export const updateUserRepo = Effect.fnUntraced(function* (
  input: UpdateUserInput,
  options?: { readonly allowSuperAdminTarget?: boolean },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  // 字段白名单由 USER_PATCH_FIELDS 单点维护（与契约 .refine 共用）；undefined 缺席、null 保留用于清空可空列
  const { departmentId, ...provided } = pickProvidedPatch(input, USER_PATCH_FIELDS)
  // 用户名变更时同步 Better Auth 展示用户名，避免两列漂移
  const patch = {
    ...provided,
    emailVerified:
      input.email === undefined
        ? undefined
        : sql`case when ${users.email} is distinct from ${input.email} then false else ${users.emailVerified} end`,
    ...(input.username !== undefined ? { displayUsername: input.username } : {}),
    updatedAt: instantToDate(now),
  }
  const whereClause = options?.allowSuperAdminTarget
    ? and(eq(users.id, input.id), isNull(users.deletedAt))
    : and(eq(users.id, input.id), eq(users.isSuperAdmin, false), isNull(users.deletedAt))
  // 调用方已锁定目标并验证可管理性，未命中更新时整个事务回滚。
  if (departmentId !== undefined) {
    yield* setUserDepartment(input.id, departmentId)
  }
  const membership = projectMembership(sql`${input.id}::uuid`)
  const rows = yield* db.use((d) => {
    const updated = d
      .$with('updated_user')
      .as(d.update(users).set(patch).where(whereClause).returning())
    return d
      .with(updated)
      .select({
        user: getColumns(updated),
        departmentId: membership.userDepartmentId,
        department: membership.userDepartment,
        binding: { roleId: roles.id, roleCode: roles.code },
      })
      .from(updated)
      .leftJoin(userRoles, eq(userRoles.userId, updated.id))
      .leftJoin(
        roles,
        and(eq(roles.id, userRoles.roleId), eq(roles.status, 'active'), isNull(roles.deletedAt)),
      )
  })
  const first = rows[0]
  if (!first) {
    return null
  }
  return {
    user: { ...toDomainUser(first.user), departmentId: first.departmentId },
    departmentCode: first.department?.code ?? null,
    departmentName: first.department?.name ?? null,
    roleBindings: rows.flatMap(({ binding }) => (binding ? [binding] : [])),
  }
})

const LOGIN_LOG_LIMITS = {
  username: 254,
  userName: 100,
  ipAddress: 128,
  userAgent: 512,
  traceId: 128,
} as const

function truncateNullableText(value: string | null, maxLength: number): string | null {
  if (value === null) {
    return null
  }
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

function truncateText(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

/** 记录管理员强制踢出下线事件到专用 `login_logs` 表（按 `LoginLogSchema` 上限截断字段，避免超长头污染审计查询） */
export const insertSessionRevokedLoginLogRepo = Effect.fnUntraced(function* (entry: {
  readonly userId: string
  readonly username: string
  readonly userName: string
  readonly departmentId: string | null
  readonly ipAddress: string | null
  readonly userAgent: string | null
  readonly traceId: string
}) {
  const db = yield* DbService
  const [inserted] = yield* db.use((d) =>
    d
      .insert(loginLogs)
      .values({
        userId: entry.userId,
        username: truncateText(entry.username, LOGIN_LOG_LIMITS.username),
        userName: truncateText(entry.userName, LOGIN_LOG_LIMITS.userName),
        departmentId: entry.departmentId,
        eventType: 'session_revoked',
        status: 'success',
        failureReason: '管理员强制踢出下线',
        ipAddress: truncateNullableText(entry.ipAddress, LOGIN_LOG_LIMITS.ipAddress),
        userAgent: truncateNullableText(entry.userAgent, LOGIN_LOG_LIMITS.userAgent),
        traceId: truncateText(entry.traceId, LOGIN_LOG_LIMITS.traceId),
      })
      .returning(),
  )
  return inserted ?? null
})

/**
 * 清理指定用户的待完成两步验证（`2fa-*`）一次性令牌及其尝试计数 / OTP 关联记录：
 * 管理员重置密码、停用或软删除账号时必须同事务清理，避免仍可凭挂起的 2FA Cookie 换取新会话。
 */
export const deleteUserTwoFactorVerificationsRepo = Effect.fnUntraced(function* (
  userIds: readonly string[],
) {
  const uniqueIds = [...new Set(userIds)]
  if (uniqueIds.length === 0) {
    return
  }
  const db = yield* DbService
  const deleted = yield* db.use((d) =>
    d
      .delete(verifications)
      .where(and(like(verifications.identifier, '2fa-%'), inArray(verifications.value, uniqueIds)))
      .returning({ identifier: verifications.identifier }),
  )
  if (deleted.length > 0) {
    const companionIdentifiers = deleted.flatMap(({ identifier }) => [
      `2fa-attempts-${identifier}`,
      `2fa-otp-${identifier}`,
    ])
    yield* db.use((d) =>
      d.delete(verifications).where(inArray(verifications.identifier, companionIdentifiers)),
    )
  }
})

export const findRolesByIdsRepo = Effect.fnUntraced(function* (roleIds: readonly string[]) {
  if (roleIds.length === 0) {
    return []
  }
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        id: roles.id,
        dataScope: roles.dataScope,
        permissions: roles.permissions,
      })
      .from(roles)
      .where(
        and(inArray(roles.id, [...roleIds]), eq(roles.status, 'active'), isNull(roles.deletedAt)),
      )
      .orderBy(asc(roles.id))
      .for('share'),
  )
  const customRoleIds = rows.filter((role) => role.dataScope === 'CUSTOM').map((role) => role.id)
  const departmentIdsByRole = yield* loadRoleDepartmentIds(customRoleIds)
  return rows.map((role) => ({
    ...role,
    customDepartmentIds: departmentIdsByRole.get(role.id) ?? [],
  }))
})

/** 由外层 `service.ts` 统一持有事务边界，repo 内不重开嵌套 `SAVEPOINT` */
export const replaceUserRolesRepo = Effect.fnUntraced(function* (
  userId: string,
  roleIds: readonly string[],
) {
  const db = yield* DbService
  const now = yield* currentInstant
  yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, userId)))
  if (roleIds.length > 0) {
    yield* db.use((d) =>
      d
        .insert(userRoles)
        .values(roleIds.map((roleId) => ({ userId, roleId, createdAt: now })))
        .onConflictDoNothing(),
    )
  }
})

/** 写入或覆盖用户凭据登录密码（不存在则插入、存在则覆盖） */
export const updateUserPasswordRepo = Effect.fnUntraced(function* (
  userId: string,
  passwordHash: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  yield* db.use((d) =>
    d
      .insert(accounts)
      .values({
        accountId: userId,
        providerId: 'credential',
        userId,
        password: passwordHash,
        createdAt: instantToDate(now),
        updatedAt: instantToDate(now),
      })
      .onConflictDoUpdate({
        target: [accounts.providerId, accounts.accountId],
        set: { password: passwordHash, updatedAt: instantToDate(now) },
      }),
  )
})

/** 更新用户强制改密标记，返回是否命中未删除用户行 */
export const updateUserMustChangePasswordRepo = Effect.fnUntraced(function* (
  userId: string,
  mustChangePassword: boolean,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({ mustChangePassword, updatedAt: instantToDate(now) })
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .returning({ id: users.id }),
  )
  return rows.length > 0
})

/**
 * 软删除用户：释放邮箱 / 用户名唯一索引，置为停用并记录删除人。
 * 仅命中未删除的非超管行，避免重复删除产生脏写与超管自锁。
 */
export const softDeleteUserRepo = Effect.fnUntraced(function* (params: {
  readonly userId: string
  readonly deletedBy: string
  readonly email: string | null
  readonly username: string
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({
        email: params.email,
        username: params.username,
        displayUsername: params.username,
        status: 'disabled',
        deletedAt: instantToDate(now),
        deletedBy: params.deletedBy,
        updatedAt: instantToDate(now),
      })
      .where(
        and(eq(users.id, params.userId), eq(users.isSuperAdmin, false), isNull(users.deletedAt)),
      )
      .returning({ id: users.id }),
  )
  return rows.length > 0
})

/**
 * 批量软删除用户：单条 UPDATE 内按 UUIDv7 随机尾段生成释放唯一索引的新标识，
 * 与 `buildSoftDeletedIdentity()` 的 `id.slice(-12)` 语义保持一致，避免逐行更新造成 N+1。
 */
export const softDeleteUsersRepo = Effect.fnUntraced(function* (
  userIds: readonly string[],
  deletedBy: string,
) {
  if (userIds.length === 0) {
    return []
  }
  const db = yield* DbService
  const now = yield* currentInstant
  const suffix = sql`right(${users.id}::text, 12)`
  const deletedUsernameSuffix = sql`${users.username} || '__del_' || ${suffix}`
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({
        email: sql`${users.email} || '.deleted.' || ${suffix}`,
        username: deletedUsernameSuffix,
        displayUsername: deletedUsernameSuffix,
        status: 'disabled',
        deletedAt: instantToDate(now),
        deletedBy,
        updatedAt: instantToDate(now),
      })
      .where(
        and(
          inArray(users.id, [...userIds]),
          eq(users.isSuperAdmin, false),
          isNull(users.deletedAt),
        ),
      )
      .returning({ id: users.id }),
  )
  return rows.map((row) => row.id)
})

/** 删除指定用户的全部角色绑定（软删除用户后同步解除角色引用） */
export const deleteUserRolesRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, userId)))
})

/** 批量删除用户角色绑定，避免软删除用户继续阻塞角色删除 */
export const deleteUsersRolesRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  if (userIds.length === 0) {
    return
  }
  const db = yield* DbService
  yield* db.use((d) => d.delete(userRoles).where(inArray(userRoles.userId, [...userIds])))
})

/**
 * 先按用户 ID 升序锁定全部目标，再由调用方在新快照下读取授权信息。
 * 超管禁用账号时把启用超管一起排序加锁，返回其 ID 供存活校验使用。
 */
export const lockTargetUsersRepo = Effect.fnUntraced(function* (
  userIds: readonly string[],
  includeActiveSuperAdmins = false,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ id: users.id, isSuperAdmin: users.isSuperAdmin, status: users.status })
      .from(users)
      .where(
        and(
          isNull(users.deletedAt),
          or(
            inArray(users.id, [...userIds]),
            includeActiveSuperAdmins
              ? and(eq(users.isSuperAdmin, true), eq(users.status, 'active'))
              : undefined,
          ),
        ),
      )
      .orderBy(asc(users.id))
      .for('update'),
  )
  return rows.filter((row) => row.isSuperAdmin && row.status === 'active').map((row) => row.id)
})

/** 批量更新用户启停状态，返回实际命中的用户 ID */
export const updateUsersStatusRepo = Effect.fnUntraced(function* (
  userIds: readonly string[],
  status: RecordStatus,
  options?: { readonly allowSuperAdminTarget?: boolean },
) {
  if (userIds.length === 0) {
    return []
  }
  const db = yield* DbService
  const now = yield* currentInstant
  const whereClause = options?.allowSuperAdminTarget
    ? and(inArray(users.id, [...userIds]), isNull(users.deletedAt))
    : and(inArray(users.id, [...userIds]), eq(users.isSuperAdmin, false), isNull(users.deletedAt))
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({ status, updatedAt: instantToDate(now) })
      .where(whereClause)
      .returning({ id: users.id }),
  )
  return rows.map((row) => row.id)
})

function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { ownerIdCol: users.id, departmentIdCol: userDepartmentId }),
  )
}

export const proposalUserRepo = Effect.fnUntraced(function* (
  id: string,
  scope: DataScopePlan,
  lock: boolean,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => {
    const q = d
      .select({
        id: users.id,
        name: users.name,
        username: users.username,
        status: users.status,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .where(and(eq(users.id, id), visibleUsers(scope)))
    return lock ? q.for('update') : q
  })
  return row && { ...row, updatedAt: dateToInstant(row.updatedAt).toString() }
})

export const visibleProposalUsersRepo = Effect.fnUntraced(function* (
  ids: readonly string[],
  scope: DataScopePlan,
) {
  if (!ids.length) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), visibleUsers(scope))),
  )
})
