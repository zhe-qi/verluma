import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import type { ScopeStrategy } from '#shared/module-manifest'
import {
  departmentLeaders,
  departments,
  roleDepartments,
  roles,
  userDepartments,
  userRoles,
  users,
} from '@verluma/db/schema'

const activeDepartment = and(isNull(departments.deletedAt), eq(departments.status, 'active'))

export function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    activeDepartment,
    toScopeSql(scope, { ownerIdCol: users.id, departmentIdCol: userDepartments.departmentId }),
  )
}

const principalScopeSql: ScopeStrategy['principalScopeSql'] = (userId) => ({
  // 按适用部门聚合，避免将一项操作的子树串到另一条任职上。
  subtreeDeptIds: sql<Record<string, string[]>>`coalesce((
    select jsonb_object_agg(tree.root_id,tree.ids)
    from (
      select ud.department_id as root_id, jsonb_agg(child.id order by child.id) as ids
      from ${userDepartments} ud
      join ${departments} root on root.id=ud.department_id and root.deleted_at is null and root.status='active'
      join ${departments} child on child.deleted_at is null and child.status='active'
        and (child.id=root.id or child.ancestors = rtrim(root.ancestors,'/') || '/' || root.id::text
          or child.ancestors like rtrim(root.ancestors,'/') || '/' || root.id::text || '/%')
      where ud.user_id=${userId}
        and exists (
          select 1 from ${userRoles} ur join ${roles} r on r.id=ur.role_id
          where ur.user_id=ud.user_id and ur.department_id=ud.department_id
            and r.status='active' and r.deleted_at is null
            and (r.data_scope='DEPT_AND_CHILDREN'
              or r.scope_overrides @> '[{"dataScope":"DEPT_AND_CHILDREN"}]'::jsonb)
        )
      group by ud.department_id
    ) tree
  ),'{}'::jsonb)`,
  // 自定义部门按角色分组；单项覆盖保留独立列表，排除已软删除的部门。
  customDeptIds: sql<Record<string, string[]>>`coalesce((
    select jsonb_object_agg(grouped.role_id, grouped.ids)
    from (
      select rd.role_id,jsonb_agg(distinct d.id) as ids
      from ${userRoles} ur
      join ${roles} r on ur.role_id=r.id and r.status='active' and r.deleted_at is null and r.data_scope='CUSTOM'
      join ${roleDepartments} rd on rd.role_id=r.id
      join ${departments} d on d.id=rd.department_id and d.deleted_at is null
      where ur.user_id=${userId}
      group by rd.role_id
    ) grouped
  ),'{}'::jsonb)`,
  overrideDeptIds: sql<string[]>`coalesce((
    select jsonb_agg(distinct d.id)
    from ${userRoles} ur
    join ${roles} r on ur.role_id=r.id and r.status='active' and r.deleted_at is null
    cross join lateral jsonb_array_elements(r.scope_overrides) o
    cross join lateral jsonb_array_elements_text(o->'customDepartmentIds') ref(id)
    join ${departments} d on d.id=ref.id::uuid and d.deleted_at is null
    where ur.user_id=${userId}
  ),'[]'::jsonb)`,
})

/** 在调用方的写事务中持有共享行锁，避免校验后的部门在提交前被软删除。 */
const lockDepartments = Effect.fnUntraced(function* (ids: readonly string[], activeOnly = false) {
  if (ids.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ id: departments.id, name: departments.name })
      .from(departments)
      .where(
        and(
          inArray(departments.id, [...ids]),
          isNull(departments.deletedAt),
          activeOnly ? eq(departments.status, 'active') : undefined,
        ),
      )
      .for('share'),
  )
})

/** 批量读取角色的自定义部门，软删除部门不再参与数据范围判定。 */
const loadRoleDepartmentIds = Effect.fnUntraced(function* (roleIds: readonly string[]) {
  const grouped = new Map<string, string[]>()
  if (roleIds.length === 0) {
    return grouped
  }
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ roleId: roleDepartments.roleId, departmentId: roleDepartments.departmentId })
      .from(roleDepartments)
      .innerJoin(departments, eq(roleDepartments.departmentId, departments.id))
      .where(
        and(
          sql`${roleDepartments.roleId} = any(${sql.param([...new Set(roleIds)])}::uuid[])`,
          isNull(departments.deletedAt),
        ),
      ),
  )
  for (const { roleId, departmentId } of rows) {
    const ids = grouped.get(roleId)
    if (ids) {
      ids.push(departmentId)
    } else {
      grouped.set(roleId, [departmentId])
    }
  }
  return grouped
})

const clearDepartmentsLeadersRepo = Effect.fnUntraced(function* (userIds: readonly string[]) {
  if (userIds.length === 0) {
    return
  }
  const db = yield* DbService
  yield* db.use((d) => d.delete(userDepartments).where(inArray(userDepartments.userId, userIds)))
  yield* db.use((d) =>
    d.delete(departmentLeaders).where(inArray(departmentLeaders.userId, userIds)),
  )
})

const lockActiveImportDepartmentRepo = Effect.fnUntraced(function* (code: string) {
  const db = yield* DbService
  const [department] = yield* db.use((d) =>
    d
      .select({ id: departments.id })
      .from(departments)
      .where(
        and(
          eq(departments.code, code),
          eq(departments.status, 'active'),
          isNull(departments.deletedAt),
        ),
      )
      .for('share'),
  )
  return department ?? null
})

export const departmentScopeStrategy: ScopeStrategy = {
  principalScopeSql,
  departmentMembers: (departmentIds) => sql`
    select distinct ${userDepartments.userId} from ${userDepartments}
    join ${departments} on ${departments.id} = ${userDepartments.departmentId}
    where ${userDepartments.departmentId} = any(${departmentIds}) and ${activeDepartment}
  `,
  filterUsers: (include, exclude) => sql`(${users.id} in (
    select ${userDepartments.userId} from ${userDepartments}
    join ${departments} on ${departments.id} = ${userDepartments.departmentId}
    where ${and(activeDepartment, include ? eq(userDepartments.departmentId, include) : undefined)}
  ) ${
    exclude
      ? sql`and not exists (
    select 1 from ${userDepartments}
    where ${userDepartments.userId} = ${users.id} and ${userDepartments.departmentId} = ${exclude}
  )`
      : sql``
  })`,
  countMembers: Effect.fnUntraced(function* (scope) {
    const db = yield* DbService
    return yield* db.use((d) => {
      // 任职关系按用户与部门唯一。总数先在完整可见集合上去重，再限制展示的部门数。
      const visible = d
        .$with('visible_members')
        .as(
          d
            .select({ userId: userDepartments.userId, departmentId: userDepartments.departmentId })
            .from(userDepartments)
            .innerJoin(departments, eq(departments.id, userDepartments.departmentId))
            .innerJoin(users, eq(users.id, userDepartments.userId))
            .where(visibleUsers(scope)),
        )
      const members = count()
      return d
        .with(visible)
        .select({
          key: departments.id,
          label: departments.name,
          code: departments.code,
          count: members,
          total: sql<number>`(select count(distinct ${visible.userId}) from ${visible})`.mapWith(
            Number,
          ),
        })
        .from(visible)
        .innerJoin(departments, eq(departments.id, visible.departmentId))
        .groupBy(departments.id)
        .orderBy(desc(members), asc(departments.id))
        .limit(50)
    })
  }),
  lockDepartments,
  findActiveDepartmentsByCodes: Effect.fnUntraced(function* (codes) {
    const db = yield* DbService
    return yield* db.use((d) =>
      d
        .select({ id: departments.id, code: departments.code })
        .from(departments)
        .where(
          and(
            inArray(departments.code, codes),
            eq(departments.status, 'active'),
            isNull(departments.deletedAt),
          ),
        ),
    )
  }),
  lockDepartmentByCode: lockActiveImportDepartmentRepo,
  loadRoleDepartments: loadRoleDepartmentIds,
  removeUsers: clearDepartmentsLeadersRepo,
  membership: (userId) => ({
    userDepartmentId: sql`(select ud.department_id from ${userDepartments} ud where ud.user_id = ${userId} and ud.is_primary)`,
    userDepartment: sql`(select jsonb_build_object('id',d.id,'name',d.name,'code',d.code)
      from ${userDepartments} ud join ${departments} d on d.id=ud.department_id and d.deleted_at is null
      where ud.user_id=${userId} and ud.is_primary)`,
    userDepartmentIds: sql`coalesce((select jsonb_agg(d.id order by d.id)
      from ${userDepartments} ud join ${departments} d on d.id=ud.department_id
      where ud.user_id=${userId} and d.deleted_at is null and d.status='active'),'[]'::jsonb)`,
    userMemberships: sql`coalesce((select jsonb_agg(jsonb_build_object('id',d.id,'name',d.name,'code',d.code) order by ud.is_primary desc,d.id)
      from ${userDepartments} ud join ${departments} d on d.id=ud.department_id
      where ud.user_id=${userId} and d.deleted_at is null),'[]'::jsonb)`,
  }),
  setUserDepartments: Effect.fnUntraced(function* (id, primaryId, departmentIds) {
    const db = yield* DbService
    // 调用方持有用户锁。先删除不再保留的任职并释放旧主部门，再写入新主部门。
    yield* db.use((d) =>
      d
        .delete(userDepartments)
        .where(
          and(
            eq(userDepartments.userId, id),
            sql`${userDepartments.departmentId} <> all(${sql.param(departmentIds)}::uuid[])`,
          ),
        ),
    )
    if (!departmentIds.length) {
      return
    }
    yield* db.use((d) =>
      d
        .update(userDepartments)
        .set({ isPrimary: false })
        .where(
          and(
            eq(userDepartments.userId, id),
            eq(userDepartments.isPrimary, true),
            sql`${userDepartments.departmentId} is distinct from ${primaryId}::uuid`,
          ),
        ),
    )
    yield* db.use((d) =>
      d
        .insert(userDepartments)
        .values(
          departmentIds.map((departmentId) => ({
            userId: id,
            departmentId,
            isPrimary: departmentId === primaryId,
          })),
        )
        .onConflictDoUpdate({
          target: [userDepartments.userId, userDepartments.departmentId],
          set: { isPrimary: sql`excluded.is_primary` },
          setWhere: sql`${userDepartments.isPrimary} <> excluded.is_primary`,
        }),
    )
  }),
  setRoleDepartments: Effect.fnUntraced(function* (roleId, ids) {
    const db = yield* DbService
    yield* db.use((d) => d.delete(roleDepartments).where(eq(roleDepartments.roleId, roleId)))
    if (ids.length) {
      yield* db.use((d) =>
        d.insert(roleDepartments).values(ids.map((departmentId) => ({ roleId, departmentId }))),
      )
    }
  }),
  findVisibleDepartmentCandidates: (keyword) =>
    Effect.flatMap(
      Effect.promise(() => import('./service.ts')),
      (service) => service.findVisibleDepartmentCandidates(keyword),
    ),
}
