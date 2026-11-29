import { and, asc, count, eq, exists, isNull, notExists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { Clock, Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { outcome } from '#shared/outcome'
import { keywordFilter, requireReturningRow } from '#shared/sql-filters'
import {
  DEPARTMENT_PATCH_FIELDS,
  pickProvidedPatch,
  type CreateDepartmentInput,
  type ListDepartmentsInput,
  type UpdateDepartmentInput,
} from '@verluma/contract'
import { departments, roleDepartments, roles, users } from '@verluma/db/schema'

const LEADER_JOIN = and(eq(departments.leaderUserId, users.id), isNull(users.deletedAt))
const childDepartment = alias(departments, 'child_department')

export const listDepartmentsRepo = Effect.fnUntraced(function* (input: ListDepartmentsInput) {
  const db = yield* DbService

  const whereClause = and(
    isNull(departments.deletedAt),
    input.status ? eq(departments.status, input.status) : undefined,
    keywordFilter(input.keyword, [departments.code, departments.name]),
    input.cursor
      ? sql`(${departments.ancestors}, ${departments.sortOrder}, ${departments.id})
          > (${input.cursor.ancestors}, ${input.cursor.sortOrder}, ${input.cursor.id}::uuid)`
      : undefined,
  )
  return yield* db.use((d) => {
    const query = d
      .select({ department: departments, leaderUserName: users.name })
      .from(departments)
      .leftJoin(users, LEADER_JOIN)
      .where(whereClause)
      .orderBy(asc(departments.ancestors), asc(departments.sortOrder), asc(departments.id))
    return input.limit === undefined ? query : query.limit(input.limit + 1)
  })
})

export const listDepartmentLevelRepo = Effect.fnUntraced(function* (parentId: string | undefined) {
  const db = yield* DbService
  const parentFilter =
    parentId === undefined ? isNull(departments.parentId) : eq(departments.parentId, parentId)

  return yield* db.use((d) =>
    d
      .select({
        department: departments,
        leaderUserName: users.name,
        hasChildren: exists(
          d
            .select({ id: childDepartment.id })
            .from(childDepartment)
            .where(
              and(eq(childDepartment.parentId, departments.id), isNull(childDepartment.deletedAt)),
            ),
        ).mapWith(Boolean),
      })
      .from(departments)
      .leftJoin(users, LEADER_JOIN)
      .where(and(isNull(departments.deletedAt), parentFilter))
      .orderBy(asc(departments.sortOrder), asc(departments.id)),
  )
})

export const findDepartmentByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ department: departments, leaderUserName: users.name })
      .from(departments)
      .leftJoin(users, LEADER_JOIN)
      .where(and(eq(departments.id, id), isNull(departments.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})

/**
 * 读取未软删除的部门并持有 `FOR SHARE` 行锁，供创建子部门时校验父部门路径。
 * `FOR SHARE` 与软删除 `UPDATE ... WHERE deleted_at IS NULL` 的 `FOR NO KEY UPDATE` 互斥，
 * 在 `db.withTransaction` 内可保证「父部门仍有效」与「写入子部门」串行化，避免留下挂在已软删父部门下的孤儿。
 */
export const findDepartmentForShareRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ department: departments })
      .from(departments)
      .where(and(eq(departments.id, id), isNull(departments.deletedAt)))
      .limit(1)
      .for('share'),
  )
  return rows[0]?.department ?? null
})

/** 校验部门负责人候选用户存在、启用且未软删除，返回归属部门用于数据范围校验 */
export const findActiveUserByIdRepo = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({
        id: users.id,
        name: users.name,
        departmentId: users.departmentId,
        status: users.status,
      })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.status, 'active'), isNull(users.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})

const countDepartmentDependentsRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [childRow] = yield* db.use((d) =>
    d
      .select({ total: count() })
      .from(departments)
      .where(and(eq(departments.parentId, id), isNull(departments.deletedAt))),
  )
  const [memberRow] = yield* db.use((d) =>
    d
      .select({ total: count() })
      .from(users)
      .where(and(eq(users.departmentId, id), isNull(users.deletedAt))),
  )
  const [roleRow] = yield* db.use((d) =>
    d
      .select({ total: count() })
      .from(roleDepartments)
      .innerJoin(roles, eq(roleDepartments.roleId, roles.id))
      .where(and(eq(roleDepartments.departmentId, id), isNull(roles.deletedAt))),
  )
  return {
    childCount: Number(childRow?.total ?? 0),
    memberCount: Number(memberRow?.total ?? 0),
    roleCount: Number(roleRow?.total ?? 0),
  }
})

export const createDepartmentRepo = Effect.fnUntraced(function* (
  input: CreateDepartmentInput,
  ancestors: string,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const rows = yield* db.use((d) =>
    d
      .insert(departments)
      .values({
        parentId: input.parentId ?? null,
        code: input.code,
        name: input.name,
        ancestors,
        sortOrder: input.sortOrder,
        status: input.status,
        leaderUserId: input.leaderUserId ?? null,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  const created = yield* requireReturningRow(rows, '组织部门')
  const reread = yield* findDepartmentByIdRepo(created.id)
  if (!reread) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: `同事务写入组织部门 ${created.id} 后未能回读负责人信息`,
    })
  }
  return reread
})

export const updateDepartmentRepo = Effect.fnUntraced(function* (
  input: UpdateDepartmentInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  // 字段白名单由 DEPARTMENT_PATCH_FIELDS 单点维护（与契约 .refine 共用）；undefined 缺席、null 保留用于清空可空列
  const patch = {
    ...pickProvidedPatch(input, DEPARTMENT_PATCH_FIELDS),
    updatedBy: actorId,
    updatedAt: now,
  }
  const rows = yield* db.use((d) =>
    d
      .update(departments)
      .set(patch)
      .where(and(eq(departments.id, input.id), isNull(departments.deletedAt)))
      .returning({ id: departments.id }),
  )
  const updated = rows[0]
  if (!updated) {
    return null
  }
  // 回读联表负责人姓名，保证 DTO 完整
  return yield* findDepartmentByIdRepo(updated.id)
})

/**
 * 原子软删除部门：将「无活跃子部门」「无未删除成员」「无未删除角色引用」检查下沉到同一 UPDATE WHERE NOT EXISTS，
 * 彻底消除并发加子部门/成员/角色引用时的 TOCTOU 竞态；软删除用户不再阻塞部门删除。0 行命中再细分原因。
 */
export const softDeleteDepartmentRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  // 独立锁语句等待并发引用提交，下一条 UPDATE 在新快照中检查依赖。
  yield* db.use((d) =>
    d
      .select({ id: departments.id })
      .from(departments)
      .where(and(eq(departments.id, id), isNull(departments.deletedAt)))
      .for('update'),
  )
  const rows = yield* db.use((d) =>
    d
      .update(departments)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(
        and(
          eq(departments.id, id),
          isNull(departments.deletedAt),
          notExists(
            d
              .select({ id: departments.id })
              .from(departments)
              .where(and(eq(departments.parentId, id), isNull(departments.deletedAt))),
          ),
          notExists(
            d
              .select({ id: users.id })
              .from(users)
              .where(and(eq(users.departmentId, id), isNull(users.deletedAt))),
          ),
          // 仍被未删除角色（CUSTOM 数据范围）引用的部门禁止删除，避免 role_departments 悬空
          notExists(
            d
              .select({ roleId: roleDepartments.roleId })
              .from(roleDepartments)
              .innerJoin(roles, eq(roleDepartments.roleId, roles.id))
              .where(and(eq(roleDepartments.departmentId, id), isNull(roles.deletedAt))),
          ),
        ),
      )
      .returning({ id: departments.id }),
  )
  if (rows[0]) {
    return outcome('deleted')
  }

  const existing = yield* findDepartmentByIdRepo(id)
  if (!existing) {
    return outcome('missing')
  }
  const deps = yield* countDepartmentDependentsRepo(id)
  if (deps.childCount > 0) {
    return outcome('has_children')
  }
  if (deps.roleCount > 0) {
    return outcome('in_use_by_roles')
  }
  return outcome('has_members')
})
