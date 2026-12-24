import { and, asc, countDistinct, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import type { ScopeStrategy } from '#shared/module-manifest'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import {
  departments,
  roleDepartments,
  roles,
  userDepartments,
  userRoles,
  users,
} from '@verluma/db/schema'

export function visibleUsers(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { ownerIdCol: users.id, departmentIdCol: userDepartments.departmentId }),
  )
}

const principalScopeSql: ScopeStrategy['principalScopeSql'] = (userId) => ({
  subtreeDeptIds: sql<readonly string[]>`coalesce(
    (select jsonb_agg(desc_d.id)
     from ${userDepartments} ud
     inner join ${departments} cur_d
       on cur_d.id = ud.department_id and cur_d.deleted_at is null
     inner join ${departments} desc_d
       on desc_d.deleted_at is null
      and (
        desc_d.id = cur_d.id
        or desc_d.ancestors = (case when cur_d.ancestors = '/' then '/' || cur_d.id::text else cur_d.ancestors || '/' || cur_d.id::text end)
        or desc_d.ancestors like (case when cur_d.ancestors = '/' then '/' || cur_d.id::text else cur_d.ancestors || '/' || cur_d.id::text end) || '/%'
      )
     where ud.user_id = ${userId}
       and exists (
         select 1 from ${userRoles} ur
         inner join ${roles} r on r.id = ur.role_id
         where ur.user_id = ${userId}
           and r.status = 'active'
           and r.deleted_at is null
           and (r.data_scope = 'DEPT_AND_CHILDREN'
                or r.scope_overrides @> '[{"dataScope":"DEPT_AND_CHILDREN"}]'::jsonb)
       )),
    '[]'::jsonb
  )`,
  // 自定义部门按角色分组；单项覆盖保留独立列表，排除已软删除的部门。
  customDeptIds: sql<Record<string, string[]>>`coalesce((
    select jsonb_object_agg(grouped.role_id, grouped.ids)
    from (
      select rd.role_id,jsonb_agg(d.id) as ids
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
      .select({ id: departments.id })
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
    d
      .update(departments)
      .set({ leaderUserId: null })
      .where(inArray(departments.leaderUserId, [...userIds])),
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
    select ${userDepartments.userId} from ${userDepartments}
    where ${userDepartments.departmentId} = any(${departmentIds})
  `,
  filterUsers: (include, exclude) => sql`${users.id} in (
    select ${userDepartments.userId} from ${userDepartments}
    where ${and(include ? eq(userDepartments.departmentId, include) : undefined, exclude ? ne(userDepartments.departmentId, exclude) : undefined)}
  )`,
  countMembers: Effect.fnUntraced(function* (scope) {
    const db = yield* DbService
    const members = countDistinct(users.id)
    return yield* db.use((d) =>
      d
        .select({
          key: departments.id,
          label: departments.name,
          code: departments.code,
          count: members,
          total: sql<number>`sum(count(*)) over ()`.mapWith(Number),
        })
        .from(userDepartments)
        .innerJoin(departments, eq(departments.id, userDepartments.departmentId))
        .innerJoin(users, eq(users.id, userDepartments.userId))
        .where(and(isNull(departments.deletedAt), visibleUsers(scope)))
        .groupBy(departments.id)
        .orderBy(desc(members), asc(departments.id))
        .limit(50),
    )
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
    userDepartmentId: sql`(select ud.department_id from ${userDepartments} ud where ud.user_id = ${userId})`,
    userDepartment: sql`(select jsonb_build_object('id',d.id,'name',d.name,'code',d.code)
    from ${userDepartments} ud join ${departments} d on d.id=ud.department_id and d.deleted_at is null where ud.user_id=${userId})`,
  }),
  setUserDepartment: Effect.fnUntraced(function* (id, departmentId) {
    const db = yield* DbService
    if (departmentId === null) {
      yield* db.use((d) => d.delete(userDepartments).where(eq(userDepartments.userId, id)))
      return
    }
    yield* db.use((d) =>
      d
        .insert(userDepartments)
        .values({ userId: id, departmentId })
        .onConflictDoUpdate({ target: userDepartments.userId, set: { departmentId } }),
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
