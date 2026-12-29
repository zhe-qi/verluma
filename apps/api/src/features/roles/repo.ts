import { and, asc, countDistinct, desc, eq, gt, inArray, isNull, notExists, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { outcome } from '#shared/outcome'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import {
  loadRoleDepartmentIds,
  setRoleDepartments,
  userDepartmentId,
  userDepartmentIds,
  usersInDepartments,
  userDepartment,
} from '#shared/scope-strategy'
import {
  keywordFilter,
  requireReturningRow,
  resolveWindowPage,
  windowTotalCountSql,
} from '#shared/sql-filters'
import {
  ROLE_SCALAR_PATCH_FIELDS,
  ROLE_SYSTEM_LOCKED_FIELDS,
  hasProvidedField,
  pickProvidedPatch,
  type CreateRoleInput,
  type ListRoleMembersInput,
  type ListRolesInput,
  type UpdateRoleInput,
} from '@verluma/contract'
import { roles, userRoles, users } from '@verluma/db/schema'

export { lockReferencedDepartments } from '#shared/scope-strategy'

const ROLE_SORT_COLUMNS = {
  code: roles.code,
  name: roles.name,
  updatedAt: roles.updatedAt,
  createdAt: roles.createdAt,
} as const

const ROLE_MEMBER_SORT_COLUMNS = {
  assignedAt: sql`min(${userRoles.createdAt})`.mapWith(userRoles.createdAt),
  name: users.name,
  username: users.username,
} as const

export const listRolesRepo = Effect.fnUntraced(function* (input: ListRolesInput) {
  const db = yield* DbService

  const whereClause = and(
    isNull(roles.deletedAt),
    input.status ? eq(roles.status, input.status) : undefined,
    keywordFilter(input.keyword, [roles.code, roles.name]),
  )
  const orderCol = ROLE_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const entries = yield* db.use((d) =>
    d
      .select({
        row: roles,
        totalCount: windowTotalCountSql(),
      })
      .from(roles)
      .where(whereClause)
      .orderBy(orderExpr, asc(roles.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  const { rows, total } = yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(roles, whereClause)),
  )

  const departmentIdsByRole = yield* loadRoleDepartmentIds(rows.map((role) => role.id))
  return {
    rows: rows.map((role) => ({
      role,
      customDepartmentIds: departmentIdsByRole.get(role.id) ?? [],
    })),
    total,
  }
})

/** 轻量无锁读取角色不可变的 `isSystem` 标记，供更新授权字段前早退拦截，避免先锁全量成员行。 */
export const findRoleSystemFlagRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ isSystem: roles.isSystem })
      .from(roles)
      .where(and(eq(roles.id, id), isNull(roles.deletedAt)))
      .limit(1),
  )
  return row ?? null
})

export const findRoleByIdRepo = Effect.fnUntraced(function* (
  id: string,
  lock?: 'share' | 'update',
) {
  const db = yield* DbService
  const rows = yield* db.use((d) => {
    const query = d
      .select()
      .from(roles)
      .where(and(eq(roles.id, id), isNull(roles.deletedAt)))
      .limit(1)
    return lock ? query.for(lock) : query
  })
  const role = rows[0]
  if (!role) {
    return null
  }
  const customDepartmentIds =
    role.dataScope === 'CUSTOM'
      ? ((yield* loadRoleDepartmentIds([role.id])).get(role.id) ?? [])
      : []
  return { role, customDepartmentIds }
})

/** 由外层 `service.ts` 统一持有事务边界，repo 内不重开嵌套 `SAVEPOINT` */
export const createRoleRepo = Effect.fnUntraced(function* (
  input: CreateRoleInput,
  customDepartmentIds: readonly string[],
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .insert(roles)
      .values({
        code: input.code,
        name: input.name,
        description: input.description ?? null,
        dataScope: input.dataScope,
        scopeOverrides: input.scopeOverrides,
        permissions: [...input.permissions],
        isSystem: false,
        status: input.status,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  const role = yield* requireReturningRow(rows, '角色')
  if (role.dataScope === 'CUSTOM' && customDepartmentIds.length > 0) {
    yield* setRoleDepartments(role.id, customDepartmentIds)
  }
  return { role, customDepartmentIds }
})

export const updateRoleRepo = Effect.fnUntraced(function* (
  input: UpdateRoleInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  // 标量字段白名单与 ROLE_PATCH_FIELDS 对齐；`customDepartmentIds` 非列字段，单独走 role_departments 替换
  const permissions = input.permissions === undefined ? undefined : [...input.permissions]
  const patch = {
    ...pickProvidedPatch(
      {
        name: input.name,
        description: input.description,
        dataScope: input.dataScope,
        scopeOverrides: input.scopeOverrides,
        permissions,
        status: input.status,
      },
      ROLE_SCALAR_PATCH_FIELDS,
    ),
    updatedBy: actorId,
    updatedAt: now,
  }
  const touchesAuthorization = hasProvidedField(input, ROLE_SYSTEM_LOCKED_FIELDS)
  const rows = yield* db.use((d) =>
    d
      .update(roles)
      .set(patch)
      .where(
        and(
          eq(roles.id, input.id),
          isNull(roles.deletedAt),
          touchesAuthorization ? eq(roles.isSystem, false) : undefined,
        ),
      )
      .returning(),
  )
  const updated = rows[0]
  if (!updated) {
    if (touchesAuthorization) {
      const [builtin] = yield* db.use((d) =>
        d
          .select({ id: roles.id })
          .from(roles)
          .where(and(eq(roles.id, input.id), isNull(roles.deletedAt), eq(roles.isSystem, true)))
          .limit(1),
      )
      if (builtin) {
        return outcome('immutable')
      }
    }
    return outcome('missing')
  }

  if (!updated.isSystem && updated.dataScope !== 'CUSTOM') {
    // 退出自定义范围时清除历史关联，避免脏数据残留
    yield* setRoleDepartments(input.id, [])
    return {
      status: 'updated' as const,
      role: updated,
      customDepartmentIds: [] as readonly string[],
    }
  }

  if (input.customDepartmentIds !== undefined) {
    const departmentIds = [...new Set(input.customDepartmentIds)]
    yield* setRoleDepartments(input.id, departmentIds)
    return { status: 'updated' as const, role: updated, customDepartmentIds: departmentIds }
  }

  const departmentIdsByRole = yield* loadRoleDepartmentIds([updated.id])
  return {
    status: 'updated' as const,
    role: updated,
    customDepartmentIds: departmentIdsByRole.get(updated.id) ?? [],
  }
})

/** 调用者已锁定并校验非内置角色，成员引用在写入时原子检查。 */
export const softDeleteRoleRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(roles)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(
        and(
          eq(roles.id, id),
          isNull(roles.deletedAt),
          eq(roles.isSystem, false),
          notExists(
            d
              .select({ roleId: userRoles.roleId })
              .from(userRoles)
              .innerJoin(users, eq(userRoles.userId, users.id))
              .where(and(eq(userRoles.roleId, id), isNull(users.deletedAt))),
          ),
        ),
      )
      .returning({ id: roles.id }),
  )
  if (!rows.length) {
    return false
  }
  yield* setRoleDepartments(id, [])
  return true
})

export const roleExistsRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.id, id), isNull(roles.deletedAt))),
  )
  return rows.length > 0
})

const manualGlobalGrant = and(
  isNull(userRoles.departmentId),
  eq(userRoles.source, 'manual'),
  eq(userRoles.sourceId, 'manual'),
)

export const listRoleMembersRepo = Effect.fnUntraced(function* (
  input: ListRoleMembersInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentFilter: usersInDepartments,
    ownerIdCol: users.id,
  })
  const primaryVisible = toScopeSql(scope, {
    departmentIdCol: userDepartmentId,
    ownerIdCol: users.id,
  })
  const whereClause = and(
    eq(userRoles.roleId, input.id),
    isNull(users.deletedAt),
    scopeFilter,
    toScopeSql(scope, {
      departmentIdCol: sql<string | null>`coalesce(${userRoles.departmentId}, ${userDepartmentId})`,
      ownerIdCol: users.id,
    }),
    keywordFilter(input.keyword, [users.name, users.username, users.email]),
  )
  const orderCol = ROLE_MEMBER_SORT_COLUMNS[input.sortBy ?? 'assignedAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const rawEntries = yield* db.use((d) =>
    d
      .select({
        id: users.id,
        name: users.name,
        username: users.username,
        email: users.email,
        departmentId: userDepartmentId,
        department: userDepartment,
        showPrimary: sql<boolean>`${primaryVisible ?? sql`true`}`,
        status: users.status,
        assignedAt: ROLE_MEMBER_SORT_COLUMNS.assignedAt,
        hasManualGlobalGrant: sql<boolean>`bool_or(${manualGlobalGrant})`,
        totalCount: windowTotalCountSql(),
      })
      .from(userRoles)
      .innerJoin(users, eq(userRoles.userId, users.id))
      .where(whereClause)
      .groupBy(users.id)
      .orderBy(orderExpr, asc(users.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(
    rawEntries.map((entry) => ({
      row: {
        id: entry.id,
        name: entry.name,
        username: entry.username,
        email: entry.email,
        departmentId: entry.showPrimary ? entry.departmentId : null,
        departmentName: entry.showPrimary ? (entry.department?.name ?? null) : null,
        status: entry.status,
        assignedAt: entry.assignedAt,
        hasManualGlobalGrant: entry.hasManualGlobalGrant,
      },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) =>
          d
            .select({ total: countDistinct(users.id) })
            .from(userRoles)
            .innerJoin(users, eq(userRoles.userId, users.id))
            .where(whereClause),
        )
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

/** 装载目标用户的全部未软删角色绑定（含暂禁角色），仅对 `CUSTOM` 角色补齐自定义部门集合 */
const loadRoleAuthorityBindingsRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return []
  }
  // 同一批成员共享的权限数组只读一次，仍包含暂禁角色。
  const bindings = yield* db.use((d) =>
    d
      .select({
        userIds: sql<string[]>`json_agg(distinct ${userRoles.userId})`,
        targetDepartmentId: userRoles.departmentId,
        id: roles.id,
        status: roles.status,
        dataScope: roles.dataScope,
        scopeOverrides: roles.scopeOverrides,
        permissions: roles.permissions,
      })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(and(inArray(userRoles.userId, userIds), isNull(roles.deletedAt)))
      .groupBy(roles.id, userRoles.departmentId),
  )
  const customRoleIds = bindings
    .filter((role) => role.dataScope === 'CUSTOM')
    .map((role) => role.id)
  const departmentIdsByRole = yield* loadRoleDepartmentIds(customRoleIds)
  return bindings.flatMap(({ userIds, ...role }) => {
    const authority = { ...role, customDepartmentIds: departmentIdsByRole.get(role.id) ?? [] }
    return userIds.map((userId) => ({ userId, authority }))
  })
})

// 先按用户 ID 锁成员和操作者，再锁角色。用一个 PostgreSQL 数组保留加锁快照，
// 避免把全体成员展开为绑定参数。操作者只有原本就是成员才进入快照。
// 先排序再按 ID 关联锁读，避免统计信息落后时反向连接，为每个用户重新扫描全体成员。
export const lockRoleMembersRepo = Effect.fnUntraced(function* (roleId: string, actorId: string) {
  const db = yield* DbService
  const [snapshot] = yield* db.executeRows<{ ids: string }>(sql`
    with targets as materialized (
      select distinct user_id as id, true as member from ${userRoles} where role_id = ${roleId}
      union all select ${actorId}::uuid, false
      order by id
    )
    select coalesce(array_agg(u.id) filter (where t.member), '{}')::text as ids
    from targets t cross join lateral (
      select id from ${users} where id = t.id and deleted_at is null for update
    ) u
  `)
  return snapshot!.ids
})

// 等待角色锁期间允许移除绑定。先求差集，仅为新增绑定检查软删状态。
export const hasNewRoleMembersRepo = Effect.fnUntraced(function* (
  roleId: string,
  lockedIds: string,
) {
  const db = yield* DbService
  const rows = yield* db.executeRows(sql`
    with added as materialized (
      select user_id from ${userRoles} where role_id = ${roleId}
      except select unnest(${lockedIds}::uuid[])
    )
    select u.id from added join ${users} u on u.id = added.user_id
    where u.deleted_at is null
    limit 1
  `)
  return rows.length > 0
})

/** 调用方已持有角色写锁，与分配时的角色共享锁串行化，停用的绑定同样参与检查。 */
export const roleBindingKindsRepo = Effect.fnUntraced(function* (roleId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({
        global: sql<boolean>`coalesce(bool_or(${userRoles.departmentId} is null),false)`,
        restricted: sql<boolean>`coalesce(bool_or(${userRoles.departmentId} is not null or ${userRoles.source} <> 'manual'),false)`,
      })
      .from(userRoles)
      .where(eq(userRoles.roleId, roleId)),
  )
  return row!
})

export const ROLE_MEMBER_BATCH_SIZE = 512

export const listRoleMemberIdsRepo = Effect.fnUntraced(function* (roleId: string, after?: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .selectDistinct({ id: userRoles.userId })
      .from(userRoles)
      .innerJoin(users, eq(userRoles.userId, users.id))
      .where(
        and(
          eq(userRoles.roleId, roleId),
          isNull(users.deletedAt),
          after ? gt(userRoles.userId, after) : undefined,
        ),
      )
      .orderBy(asc(userRoles.userId))
      .limit(ROLE_MEMBER_BATCH_SIZE),
  )
  return rows.map(({ id }) => id)
})

export const lockMemberTargetsRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, [...userIds]), isNull(users.deletedAt)))
      .orderBy(asc(users.id))
      .for('update'),
  )
})

/** 装载目标用户及其全部未软删角色（含暂禁角色），供双向防越级与行级数据范围校验使用 */
export const findTargetUsersForRoleRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  const db = yield* DbService
  const uniqueIds = [...new Set(userIds)]
  if (uniqueIds.length === 0) {
    return []
  }
  const baseUsers = yield* db.use((d) =>
    d
      .select({
        id: users.id,
        departmentId: userDepartmentId,
        departmentIds: userDepartmentIds,
        isSuperAdmin: users.isSuperAdmin,
      })
      .from(users)
      .where(and(inArray(users.id, uniqueIds), isNull(users.deletedAt))),
  )
  const roleBindings = yield* loadRoleAuthorityBindingsRepo(uniqueIds)
  const bindingsByUser = Map.groupBy(roleBindings, (binding) => binding.userId)
  return baseUsers.map((user) => ({
    ...user,
    authorityRoles: (bindingsByUser.get(user.id) ?? []).map((binding) => binding.authority),
  }))
})

export const assignRoleMembersRepo = Effect.fnUntraced(function* (
  roleId: string,
  userIds: readonly string[],
) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return []
  }
  const now = yield* currentInstant
  const inserted = yield* db.use((d) =>
    d
      .insert(userRoles)
      .values(userIds.map((userId) => ({ userId, roleId, createdAt: now })))
      .onConflictDoNothing()
      .returning({ userId: userRoles.userId }),
  )
  return inserted.map((row) => row.userId)
})

export const removeRoleMembersRepo = Effect.fnUntraced(function* (
  roleId: string,
  userIds: readonly string[],
) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return []
  }
  const removed = yield* db.use((d) =>
    d
      .delete(userRoles)
      .where(
        and(
          eq(userRoles.roleId, roleId),
          inArray(userRoles.userId, [...userIds]),
          manualGlobalGrant,
        ),
      )
      .returning({ userId: userRoles.userId }),
  )
  return removed.map((row) => row.userId)
})
