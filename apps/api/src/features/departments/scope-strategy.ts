import { and, asc, countDistinct, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import type { ScopeStrategy } from '#shared/module-manifest'
import { DATA_SCOPE_RANK } from '#shared/scope-plan'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { type DataScopeType } from '@verluma/contract/enums'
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

function resolveHighestDataScope(scopes: readonly DataScopeType[]): DataScopeType {
  let highest: DataScopeType = 'SELF_ONLY'
  for (const scope of scopes) {
    if (DATA_SCOPE_RANK[scope] > DATA_SCOPE_RANK[highest]) {
      highest = scope
    }
  }
  return highest
}

const principalScopeSql: ScopeStrategy['principalScopeSql'] = (userId, isSuperAdmin) => ({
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
       and not ${isSuperAdmin}
       and exists (
         select 1 from ${userRoles} ur
         inner join ${roles} r on r.id = ur.role_id
         where ur.user_id = ${userId}
           and r.status = 'active'
           and r.deleted_at is null
           and r.data_scope = 'DEPT_AND_CHILDREN'
       )
       and not exists (
         select 1 from ${userRoles} ur
         inner join ${roles} r on r.id = ur.role_id
         where ur.user_id = ${userId}
           and r.status = 'active'
           and r.deleted_at is null
           and r.data_scope = 'ALL'
       )),
    '[]'::jsonb
  )`,
  customDeptIds: sql<readonly string[]>`coalesce(
    (select jsonb_agg(distinct rd.department_id)
     from ${userRoles} ur
     inner join ${roles} r on r.id = ur.role_id
     inner join ${roleDepartments} rd on rd.role_id = r.id
     inner join ${departments} d on d.id = rd.department_id
     where ur.user_id = ${userId}
       and r.status = 'active'
       and r.deleted_at is null
       and r.data_scope = 'CUSTOM'
       and d.deleted_at is null
       and not ${isSuperAdmin}
       and not exists (
         select 1 from ${userRoles} ur2
         inner join ${roles} r2 on r2.id = ur2.role_id
         where ur2.user_id = ${userId}
           and r2.status = 'active'
           and r2.deleted_at is null
           and r2.data_scope = 'ALL'
       )),
    '[]'::jsonb
  )`,
})

const resolvePrincipalScope: ScopeStrategy['resolvePrincipalScope'] = (
  membership,
  isSuperAdmin,
  roleRows,
  scopeIds,
) => {
  const activeDepartmentId = membership.department?.id ?? null
  const roleScopes = roleRows.map((r) => r.dataScope)
  const hasDeptAndChildren = roleScopes.includes('DEPT_AND_CHILDREN')
  const hasDeptOnly = roleScopes.includes('DEPT_ONLY')
  const hasCustom = roleScopes.includes('CUSTOM')

  let dataScope: DataScopeType = isSuperAdmin ? 'ALL' : resolveHighestDataScope(roleScopes)
  let visibleDepartmentIds: string[] = []
  let subtreeDepartmentIds: string[] = []

  if (dataScope !== 'ALL') {
    // 区分「子树闭合可见部门（仅 DEPT_AND_CHILDREN 展开）」与「标准可见部门 / CUSTOM 扁平可见部门」：
    // - visibleDepartmentIds = standardVisible ∪ customVisible，供列表/单行行级可见性判定；
    // - subtreeDepartmentIds 仅保留 DEPT_AND_CHILDREN 展开的本部门及全部后代，严禁混入 CUSTOM 扁平部门，
    //   避免 DEPT_AND_CHILDREN + CUSTOM 组合击穿防提权与双向防越级守卫。
    const standardVisible = new Set<string>()
    const subtreeVisible = new Set<string>()
    if (activeDepartmentId !== null) {
      if (hasDeptOnly && !hasDeptAndChildren) {
        standardVisible.add(activeDepartmentId)
      }
      if (hasDeptAndChildren) {
        for (const deptId of scopeIds.subtreeDeptIds) {
          standardVisible.add(deptId)
          subtreeVisible.add(deptId)
        }
      }
    }

    const customVisible = new Set<string>(hasCustom ? scopeIds.customDeptIds : [])

    visibleDepartmentIds = [...new Set([...standardVisible, ...customVisible])]
    subtreeDepartmentIds = [...subtreeVisible]

    // 标准部门范围（不含 CUSTOM）单独求最高值，避免 CUSTOM 绑定额外部门把更高标准范围反向降级
    const highestStandardScope = resolveHighestDataScope(
      roleScopes.filter((scope) => scope !== 'CUSTOM'),
    )
    if (highestStandardScope === 'DEPT_AND_CHILDREN') {
      if (subtreeVisible.size > 0) {
        // 有效持有部门及子部门范围时，CUSTOM 部门仅做可见集合并集，子树闭合集合独立保留在 subtreeDepartmentIds
        dataScope = 'DEPT_AND_CHILDREN'
      } else {
        // 归属部门为空或已软删导致无有效子树时，若有 CUSTOM 扁平部门则降级为 CUSTOM，否则退化为 SELF_ONLY
        dataScope = hasCustom && customVisible.size > 0 ? 'CUSTOM' : 'SELF_ONLY'
      }
    } else {
      // 仅当 CUSTOM 部门确实带来标准范围之外的新部门时才提升为 CUSTOM；
      // 自定义部门全部软删（customVisible 为空）时保持有效标准范围，无有效标准部门（归属部门为空或已软删）则回落 SELF_ONLY
      const effectiveStandardScope: DataScopeType =
        highestStandardScope === 'DEPT_ONLY' && standardVisible.size === 0
          ? 'SELF_ONLY'
          : highestStandardScope
      const customAddsExtra = [...customVisible].some((id) => !standardVisible.has(id))
      dataScope = hasCustom && customAddsExtra ? 'CUSTOM' : effectiveStandardScope
    }
  }

  return {
    dataScope,
    visibleDepartmentIds,
    subtreeDepartmentIds,
    departmentId: membership.departmentId,
    departmentName: membership.department?.name ?? null,
  }
}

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
  resolvePrincipalScope,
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
        .where(
          and(
            isNull(users.deletedAt),
            isNull(departments.deletedAt),
            toScopeSql(scope, { departmentIdCol: departments.id }),
          ),
        )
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
