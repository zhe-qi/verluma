import {
  and,
  asc,
  desc,
  eq,
  exists,
  getColumns,
  inArray,
  isNull,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { outcome } from '#shared/outcome'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { keywordFilter, requireReturningRow } from '#shared/sql-filters'
import {
  DEPARTMENT_PATCH_FIELDS,
  pickProvidedPatch,
  type CreateDepartmentInput,
  type ListDepartmentLevelInput,
  type ListDepartmentsInput,
  type UpdateDepartmentInput,
} from '@verluma/contract'
import {
  departments,
  roleDepartments,
  roles,
  userDepartments,
  userRoles,
  users,
} from '@verluma/db/schema'

import { visibleUsers } from './scope-strategy.ts'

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

export const listDepartmentLevelRepo = Effect.fnUntraced(function* ({
  parentId,
  limit,
}: ListDepartmentLevelInput) {
  const db = yield* DbService
  const parentFilter =
    parentId === undefined ? isNull(departments.parentId) : eq(departments.parentId, parentId)

  return yield* db.use((d) => {
    const query = d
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
      .orderBy(asc(departments.sortOrder), asc(departments.id))
    return limit === undefined ? query : query.limit(limit)
  })
})

function leaderMembership(d: DrizzleDb, leaderId: string) {
  return d
    .select({ departmentId: userDepartments.departmentId })
    .from(userDepartments)
    .where(eq(userDepartments.userId, leaderId))
    .for('share')
}

function departmentLeaderName(d: DrizzleDb) {
  const query = d.select({ name: users.name }).from(users).where(LEADER_JOIN)
  return sql<string | null>`(${query})`
}

export const findLeaderDepartmentIdRepo = Effect.fnUntraced(function* (leaderId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => leaderMembership(d, leaderId))
  return row?.departmentId ?? null
})

export const lockDepartmentByIdRepo = Effect.fnUntraced(function* (
  id: string,
  candidateId?: string | null,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({
        department: departments,
        // 并发更换负责人时，LEFT JOIN 可能保留旧姓名。标量子查询按锁定行的负责人 ID 取值。
        leaderUserName: departmentLeaderName(d),
        // 用户锁等待结束后，再用这条新语句读取候选人归属。
        candidateDepartmentId: candidateId
          ? sql<string | null>`(${leaderMembership(d, candidateId)})`
          : sql<null>`null`,
      })
      .from(departments)
      .where(and(eq(departments.id, id), isNull(departments.deletedAt)))
      .for('update'),
  )
  return row ?? null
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

/** 先按 ID 锁操作者和候选人，再锁操作者全部未软删角色。KEY SHARE 无法阻止停用账号。 */
export const lockDepartmentUsersRepo = Effect.fnUntraced(function* (
  actorId: string,
  leaderUserId: string | null | undefined,
) {
  const db = yield* DbService
  const hasLeader = typeof leaderUserId === 'string'
  const rows = yield* db.use((d) =>
    d
      .select({ id: users.id, status: users.status, deletedAt: users.deletedAt })
      .from(users)
      .where(inArray(users.id, hasLeader ? [actorId, leaderUserId] : [actorId]))
      .orderBy(asc(users.id))
      .for('share'),
  )
  yield* db.use((d) =>
    d
      .select({ id: roles.id })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(and(eq(userRoles.userId, actorId), isNull(roles.deletedAt)))
      .orderBy(asc(roles.id))
      .for('share', { of: roles }),
  )
  const leader = rows.find((row) => row.id === leaderUserId)
  return leader?.status === 'active' && leader.deletedAt === null ? leader.id : null
})

/** 写入时投影负责人姓名，和列表共用未软删除的关联条件。 */
function departmentReturning(d: DrizzleDb) {
  return { ...getColumns(departments), leaderUserName: departmentLeaderName(d) }
}

export const createDepartmentRepo = Effect.fnUntraced(function* (
  input: CreateDepartmentInput,
  ancestors: string,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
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
      .returning(departmentReturning(d)),
  )
  const created = yield* requireReturningRow(rows, '组织部门')
  return { department: created, leaderUserName: created.leaderUserName }
})

export const updateDepartmentRepo = Effect.fnUntraced(function* (
  input: UpdateDepartmentInput,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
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
      .returning(departmentReturning(d)),
  )
  const updated = rows[0]
  return updated ? { department: updated, leaderUserName: updated.leaderUserName } : null
})

/** 删除条件和失败诊断共用引用范围，已软删除的记录不阻塞操作。 */
function childReferences(d: DrizzleDb, id: string) {
  return d
    .select({ id: departments.id })
    .from(departments)
    .where(and(eq(departments.parentId, id), isNull(departments.deletedAt)))
}

function roleReferences(d: DrizzleDb, id: string) {
  return d
    .select({ id: roles.id })
    .from(roles)
    .where(
      and(
        isNull(roles.deletedAt),
        or(
          exists(
            d
              .select({ id: roleDepartments.roleId })
              .from(roleDepartments)
              .where(
                and(eq(roleDepartments.roleId, roles.id), eq(roleDepartments.departmentId, id)),
              ),
          ),
          sql`${roles.scopeOverrides} @> ${JSON.stringify([{ customDepartmentIds: [id.toLowerCase()] }])}::jsonb`,
        ),
      ),
    )
}

/** 调用者已锁定未删除的部门，独立 UPDATE 在新快照内检查并发提交的引用。 */
export const softDeleteDepartmentRepo = Effect.fnUntraced(function* (id: string, actorId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(departments)
      .set({ deletedAt: now, updatedBy: actorId, updatedAt: now })
      .where(
        and(
          eq(departments.id, id),
          isNull(departments.deletedAt),
          notExists(childReferences(d, id)),
          notExists(
            d
              .select({ id: users.id })
              .from(userDepartments)
              .innerJoin(users, eq(users.id, userDepartments.userId))
              .where(and(eq(userDepartments.departmentId, id), isNull(users.deletedAt))),
          ),
          notExists(roleReferences(d, id)),
        ),
      )
      .returning({ id: departments.id }),
  )
  if (rows[0]) {
    return outcome('deleted')
  }

  const reasons = yield* db.use((d) =>
    d
      .select({
        status: sql<'has_children' | 'in_use_by_roles' | 'has_members'>`case
        when ${exists(childReferences(d, id))} then 'has_children'
        when ${exists(roleReferences(d, id))} then 'in_use_by_roles'
        else 'has_members' end`,
      })
      .from(departments)
      .where(eq(departments.id, id)),
  )
  const reason = yield* requireReturningRow(reasons, '组织部门')
  return outcome(reason.status)
})

export const semanticDepartmentsRepo = Effect.fnUntraced(function* (
  keyword: string,
  scope: DataScopePlan,
  directory: boolean,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: departments.id, name: departments.name, code: departments.code })
      .from(departments)
      .where(
        and(
          isNull(departments.deletedAt),
          keywordFilter(keyword, [departments.name, departments.code]),
          directory
            ? toScopeSql(scope, { departmentIdCol: departments.id })
            : exists(
                d
                  .select({ id: users.id })
                  .from(userDepartments)
                  .innerJoin(users, eq(users.id, userDepartments.userId))
                  .where(
                    and(eq(userDepartments.departmentId, departments.id), visibleUsers(scope)),
                  ),
              ),
        ),
      )
      .orderBy(
        desc(or(eq(departments.name, keyword), eq(departments.code, keyword))!),
        asc(departments.name),
        asc(departments.id),
      )
      .limit(6),
  )
})
