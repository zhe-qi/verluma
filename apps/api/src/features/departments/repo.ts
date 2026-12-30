import { and, asc, desc, eq, exists, inArray, isNull, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { outcome } from '#shared/outcome'
import { keywordFilter, requireReturningRow } from '#shared/sql-filters'
import {
  DEPARTMENT_PATCH_FIELDS,
  pickProvidedPatch,
  type CreateDepartmentInput,
  type Department,
  type ListDepartmentLevelInput,
  type ListDepartmentsInput,
  type UpdateDepartmentInput,
} from '@verluma/contract'
import {
  departmentLeaders,
  departments,
  roleDepartments,
  roles,
  userDepartments,
  userRoles,
  users,
} from '@verluma/db/schema'

import { visibleUsers } from './scope-strategy.ts'

// 在每个部门内聚合，保证负责人数量不会改变分页或树节点个数。
const leaders = sql<Department['leaders']>`coalesce((
  select jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name) order by u.id)
  from ${departmentLeaders} dl
  join ${users} u on dl.user_id = u.id
  where dl.department_id = ${departments}.id and u.deleted_at is null
), '[]'::jsonb)`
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
      .select({ department: departments, leaders })
      .from(departments)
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
        leaders,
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
      .where(and(isNull(departments.deletedAt), parentFilter))
      .orderBy(asc(departments.sortOrder), asc(departments.id))
    return limit === undefined ? query : query.limit(limit)
  })
})

// 使用获取用户锁后的新快照，防止等待期间候选人被调岗、停用或删除。
export const findLeaderCandidatesRepo = Effect.fnUntraced(function* (ids: readonly string[]) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: users.id, name: users.name, departmentId: departments.id })
      .from(users)
      .leftJoin(
        userDepartments,
        and(eq(userDepartments.userId, users.id), eq(userDepartments.isPrimary, true)),
      )
      .leftJoin(
        departments,
        and(
          eq(departments.id, userDepartments.departmentId),
          isNull(departments.deletedAt),
          eq(departments.status, 'active'),
        ),
      )
      .where(and(inArray(users.id, ids), eq(users.status, 'active'), isNull(users.deletedAt)))
      .orderBy(asc(users.id)),
  )
})

export const lockDepartmentByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const [department] = yield* db.use((d) =>
    d
      .select()
      .from(departments)
      .where(and(eq(departments.id, id), isNull(departments.deletedAt)))
      .for('update'),
  )
  if (!department) {
    return null
  }
  // 等待部门行锁后另起一条查询，审计前值必须看到上次提交的全部负责人。
  const current = yield* db.use((d) =>
    d
      .select({ id: users.id, name: users.name })
      .from(departmentLeaders)
      .innerJoin(users, eq(departmentLeaders.userId, users.id))
      .where(and(eq(departmentLeaders.departmentId, id), isNull(users.deletedAt)))
      .orderBy(asc(users.id)),
  )
  return { department, leaders: current }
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
  leaderUserIds: readonly string[],
) {
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, [actorId, ...leaderUserIds]))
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
})

/** 持有部门锁时增删负责人差集，保留未变的关系。 */
const setLeaders = Effect.fnUntraced(function* (
  departmentId: string,
  before: Department['leaders'],
  after: Department['leaders'],
) {
  const db = yield* DbService
  const previous = new Set(before.map(({ id }) => id))
  const next = new Set(after.map(({ id }) => id))
  const removed = [...previous.difference(next)]
  const added = [...next.difference(previous)]
  if (removed.length) {
    yield* db.use((d) =>
      d
        .delete(departmentLeaders)
        .where(
          and(
            eq(departmentLeaders.departmentId, departmentId),
            inArray(departmentLeaders.userId, removed),
          ),
        ),
    )
  }
  if (added.length) {
    yield* db.use((d) =>
      d.insert(departmentLeaders).values(added.map((userId) => ({ departmentId, userId }))),
    )
  }
})

export const createDepartmentRepo = Effect.fnUntraced(function* (
  input: CreateDepartmentInput,
  ancestors: string,
  actorId: string,
  candidates: Department['leaders'],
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
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
  )
  const created = yield* requireReturningRow(rows, '组织部门')
  yield* setLeaders(created.id, [], candidates)
  return { department: created, leaders: candidates }
})

export const updateDepartmentRepo = Effect.fnUntraced(function* (
  input: UpdateDepartmentInput,
  actorId: string,
  previous: Department['leaders'],
  candidates: Department['leaders'],
) {
  const db = yield* DbService
  const now = yield* currentInstant
  // 负责人单独写关联表，未提交时保留当前关系。
  const { leaderUserIds, ...fields } = pickProvidedPatch(input, DEPARTMENT_PATCH_FIELDS)
  const patch = {
    ...fields,
    updatedBy: actorId,
    updatedAt: now,
  }
  const rows = yield* db.use((d) =>
    d
      .update(departments)
      .set(patch)
      .where(and(eq(departments.id, input.id), isNull(departments.deletedAt)))
      .returning(),
  )
  const updated = rows[0]
  if (!updated) {
    return null
  }
  if (leaderUserIds !== undefined) {
    yield* setLeaders(input.id, previous, candidates)
  }
  return { department: updated, leaders: leaderUserIds === undefined ? previous : candidates }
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
