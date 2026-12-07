import { and, asc, countDistinct, desc, eq, inArray, isNull, like, ne, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService, type DbServiceShape } from '#infra/db.layer'
import type { ScopeStrategy } from '#shared/module-manifest'
import { DATA_SCOPE_RANK } from '#shared/scope-plan'
import { toScopeSql } from '#shared/scope-sql'
import { type DataScopeType } from '@verluma/contract/enums'
import { departments, userDepartments, roleDepartments, users } from '@verluma/db/schema'

function resolveHighestDataScope(scopes: readonly DataScopeType[]): DataScopeType {
  let highest: DataScopeType = 'SELF_ONLY'
  for (const scope of scopes) {
    if (DATA_SCOPE_RANK[scope] > DATA_SCOPE_RANK[highest]) {
      highest = scope
    }
  }
  return highest
}

const loadPrincipal = Effect.fnUntraced(function* (
  db: DbServiceShape,
  membership: { departmentId: string | null; department: { id: string; name: string } | null },
  isSuperAdmin: boolean,
  roleRows: readonly { id: string; dataScope: DataScopeType }[],
) {
  const activeDepartmentId = membership.department?.id ?? null
  const roleScopes = roleRows.map((r) => r.dataScope)
  const hasDeptAndChildren = roleScopes.includes('DEPT_AND_CHILDREN')
  const hasDeptOnly = roleScopes.includes('DEPT_ONLY')
  const customRoleIds = roleRows.filter((r) => r.dataScope === 'CUSTOM').map((r) => r.id)
  const hasCustom = customRoleIds.length > 0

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
        const currentDepts = yield* db.use((d) =>
          d
            .select({ id: departments.id, ancestors: departments.ancestors })
            .from(departments)
            .where(and(eq(departments.id, activeDepartmentId), isNull(departments.deletedAt)))
            .limit(1),
        )
        const currentDept = currentDepts[0]
        if (currentDept) {
          const descendantPrefix =
            currentDept.ancestors === '/'
              ? `/${currentDept.id}`
              : `${currentDept.ancestors}/${currentDept.id}`
          const matchedDepts = yield* db.use((d) =>
            d
              .select({ id: departments.id })
              .from(departments)
              .where(
                and(
                  isNull(departments.deletedAt),
                  or(
                    eq(departments.id, currentDept.id),
                    eq(departments.ancestors, descendantPrefix),
                    like(departments.ancestors, `${descendantPrefix}/%`),
                  ),
                ),
              ),
          )
          for (const dept of matchedDepts) {
            standardVisible.add(dept.id)
            subtreeVisible.add(dept.id)
          }
        }
      }
    }

    const customVisible = new Set<string>()
    if (hasCustom) {
      const customDepts = yield* db.use((d) =>
        d
          .select({ departmentId: roleDepartments.departmentId })
          .from(roleDepartments)
          .innerJoin(departments, eq(roleDepartments.departmentId, departments.id))
          .where(
            and(inArray(roleDepartments.roleId, customRoleIds), isNull(departments.deletedAt)),
          ),
      )
      for (const row of customDepts) {
        customVisible.add(row.departmentId)
      }
    }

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
        and(inArray(roleDepartments.roleId, [...new Set(roleIds)]), isNull(departments.deletedAt)),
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
  loadPrincipal,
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
