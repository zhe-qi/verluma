import { and, asc, count, desc, eq, inArray, isNull, notExists } from 'drizzle-orm'
import { Clock, Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { outcome } from '#shared/outcome'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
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
import { departments, roleDepartments, roles, userRoles, users } from '@verluma/db/schema'

const ROLE_SORT_COLUMNS = {
  code: roles.code,
  name: roles.name,
  updatedAt: roles.updatedAt,
  createdAt: roles.createdAt,
} as const

const ROLE_MEMBER_SORT_COLUMNS = {
  assignedAt: userRoles.createdAt,
  name: users.name,
  username: users.username,
} as const

/** 批量装载角色的自定义数据范围部门 ID，按角色 ID 分组 */
const loadRoleDepartmentIdsRepo = Effect.fnUntraced(function* (roleIds: readonly string[]) {
  const db = yield* DbService
  const grouped = new Map<string, string[]>()
  if (roleIds.length === 0) {
    return grouped
  }
  const rows = yield* db.use((d) =>
    d
      .select({ roleId: roleDepartments.roleId, departmentId: roleDepartments.departmentId })
      .from(roleDepartments)
      .innerJoin(departments, eq(roleDepartments.departmentId, departments.id))
      .where(and(inArray(roleDepartments.roleId, [...roleIds]), isNull(departments.deletedAt))),
  )
  for (const row of rows) {
    const bucket = grouped.get(row.roleId)
    if (bucket) {
      bucket.push(row.departmentId)
    } else {
      grouped.set(row.roleId, [row.departmentId])
    }
  }
  return grouped
})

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
    db
      .use((d) => d.select({ total: count() }).from(roles).where(whereClause))
      .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )

  const departmentIdsByRole = yield* loadRoleDepartmentIdsRepo(rows.map((role) => role.id))
  return {
    rows: rows.map((role) => ({
      role,
      customDepartmentIds: departmentIdsByRole.get(role.id) ?? [],
    })),
    total,
  }
})

export const findRoleByIdRepo = Effect.fnUntraced(function* (
  id: string,
  lock: 'share' | 'update' = 'share',
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(roles)
      .where(and(eq(roles.id, id), isNull(roles.deletedAt)))
      .limit(1)
      .for(lock),
  )
  const role = rows[0]
  if (!role) {
    return null
  }
  const departmentIdsByRole = yield* loadRoleDepartmentIdsRepo([role.id])
  return { role, customDepartmentIds: departmentIdsByRole.get(role.id) ?? [] }
})

/** 校验自定义数据范围部门均存在且未软删除，返回命中的有效部门行 */
export const findActiveDepartmentsByIdsRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: departments.id })
      .from(departments)
      .where(and(inArray(departments.id, [...ids]), isNull(departments.deletedAt)))
      .for('share'),
  )
})

/** 由外层 `service.ts` 统一持有事务边界，repo 内不重开嵌套 `SAVEPOINT` */
export const createRoleRepo = Effect.fnUntraced(function* (
  input: CreateRoleInput,
  customDepartmentIds: readonly string[],
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .insert(roles)
      .values({
        code: input.code,
        name: input.name,
        description: input.description ?? null,
        dataScope: input.dataScope,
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
    yield* db.use((d) =>
      d.insert(roleDepartments).values(
        customDepartmentIds.map((departmentId) => ({
          roleId: role.id,
          departmentId,
          createdAt: now,
        })),
      ),
    )
  }
  return { role, customDepartmentIds }
})

export const updateRoleRepo = Effect.fnUntraced(function* (
  input: UpdateRoleInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  // 标量字段白名单与 ROLE_PATCH_FIELDS 对齐；`customDepartmentIds` 非列字段，单独走 role_departments 替换
  const permissions = input.permissions === undefined ? undefined : [...input.permissions]
  const patch = {
    ...pickProvidedPatch(
      {
        name: input.name,
        description: input.description,
        dataScope: input.dataScope,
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
    yield* db.use((d) => d.delete(roleDepartments).where(eq(roleDepartments.roleId, input.id)))
    return {
      status: 'updated' as const,
      role: updated,
      customDepartmentIds: [] as readonly string[],
    }
  }

  if (input.customDepartmentIds !== undefined) {
    const departmentIds = [...new Set(input.customDepartmentIds)]
    yield* db.use((d) => d.delete(roleDepartments).where(eq(roleDepartments.roleId, input.id)))
    if (departmentIds.length > 0) {
      yield* db.use((d) =>
        d.insert(roleDepartments).values(
          departmentIds.map((departmentId) => ({
            roleId: input.id,
            departmentId,
            createdAt: now,
          })),
        ),
      )
    }
    return { status: 'updated' as const, role: updated, customDepartmentIds: departmentIds }
  }

  const departmentIdsByRole = yield* loadRoleDepartmentIdsRepo([updated.id])
  return {
    status: 'updated' as const,
    role: updated,
    customDepartmentIds: departmentIdsByRole.get(updated.id) ?? [],
  }
})

/**
 * 软删除四态：`is_system = false` 与 `NOT EXISTS(user_roles)` 原子下沉到单条 SQL，
 * 彻底消除“先查绑定数再软删” TOCTOU 竞态；命中 0 行时再区分「不存在」「内置角色」「正被用户引用」。
 */
export const softDeleteRoleRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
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
  if (rows[0]) {
    return outcome('deleted')
  }

  const [existing] = yield* db.use((d) =>
    d
      .select({ isSystem: roles.isSystem })
      .from(roles)
      .where(and(eq(roles.id, id), isNull(roles.deletedAt)))
      .limit(1),
  )
  if (!existing) {
    return outcome('missing')
  }
  if (existing.isSystem) {
    return outcome('builtin')
  }
  return outcome('in_use')
})

export const listRoleMembersRepo = Effect.fnUntraced(function* (
  input: ListRoleMembersInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: users.departmentId,
    ownerIdCol: users.id,
  })
  const whereClause = and(
    eq(userRoles.roleId, input.id),
    isNull(users.deletedAt),
    scopeFilter,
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
        departmentId: users.departmentId,
        departmentName: departments.name,
        status: users.status,
        assignedAt: userRoles.createdAt,
        totalCount: windowTotalCountSql(),
      })
      .from(userRoles)
      .innerJoin(users, eq(userRoles.userId, users.id))
      .leftJoin(
        departments,
        and(eq(users.departmentId, departments.id), isNull(departments.deletedAt)),
      )
      .where(whereClause)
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
        departmentId: entry.departmentId,
        departmentName: entry.departmentName,
        status: entry.status,
        assignedAt: entry.assignedAt,
      },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) =>
          d
            .select({ total: count() })
            .from(userRoles)
            .innerJoin(users, eq(userRoles.userId, users.id))
            .where(whereClause),
        )
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

const loadActiveRoleBindingsRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return []
  }
  const bindings = yield* db.use((d) =>
    d
      .select({
        userId: userRoles.userId,
        roleId: roles.id,
        dataScope: roles.dataScope,
        permissions: roles.permissions,
      })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(
        and(
          inArray(userRoles.userId, [...userIds]),
          eq(roles.status, 'active'),
          isNull(roles.deletedAt),
        ),
      ),
  )
  const uniqueRoleIds = [...new Set(bindings.map((binding) => binding.roleId))]
  const departmentIdsByRole = yield* loadRoleDepartmentIdsRepo(uniqueRoleIds)
  return bindings.map((binding) => ({
    ...binding,
    customDepartmentIds: departmentIdsByRole.get(binding.roleId) ?? [],
  }))
})

// 先按统一顺序锁成员用户，再锁角色；角色锁内重新取成员集，以识别等待期间的新增绑定。
export const findRoleMemberIdsRepo = Effect.fnUntraced(function* (
  roleId: string,
  lockUsers = false,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) => {
    const query = d
      .select({ id: users.id })
      .from(userRoles)
      .innerJoin(users, eq(userRoles.userId, users.id))
      .where(and(eq(userRoles.roleId, roleId), isNull(users.deletedAt)))
      .orderBy(asc(users.id))
    return lockUsers ? query.for('update', { of: users }) : query
  })
  return rows.map((row) => row.id)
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

/** 装载目标用户及其启用角色，供双向防越级与行级数据范围校验使用 */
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
        departmentId: users.departmentId,
        isSuperAdmin: users.isSuperAdmin,
      })
      .from(users)
      .where(and(inArray(users.id, uniqueIds), isNull(users.deletedAt))),
  )
  const roleBindings = yield* loadActiveRoleBindingsRepo(uniqueIds)
  const bindingsByUser = Map.groupBy(roleBindings, (binding) => binding.userId)
  return baseUsers.map((user) => ({
    ...user,
    roles: (bindingsByUser.get(user.id) ?? []).map((binding) => ({
      dataScope: binding.dataScope,
      permissions: binding.permissions,
      customDepartmentIds: binding.customDepartmentIds,
    })),
  }))
})

export const assignRoleMembersRepo = Effect.fnUntraced(function* (
  roleId: string,
  userIds: readonly string[],
) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return 0
  }
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const inserted = yield* db.use((d) =>
    d
      .insert(userRoles)
      .values(userIds.map((userId) => ({ userId, roleId, createdAt: now })))
      .onConflictDoNothing()
      .returning({ userId: userRoles.userId }),
  )
  return inserted.length
})

export const removeRoleMembersRepo = Effect.fnUntraced(function* (
  roleId: string,
  userIds: readonly string[],
) {
  const db = yield* DbService
  if (userIds.length === 0) {
    return 0
  }
  const removed = yield* db.use((d) =>
    d
      .delete(userRoles)
      .where(and(eq(userRoles.roleId, roleId), inArray(userRoles.userId, [...userIds])))
      .returning({ userId: userRoles.userId }),
  )
  return removed.length
})
