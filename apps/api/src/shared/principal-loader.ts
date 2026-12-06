import { and, eq, inArray, isNull, like, or } from 'drizzle-orm'
import { Effect } from 'effect'

import { CurrentTx, DbService, type DbServiceShape } from '#infra/db.layer'
import { isPermission, type Permission } from '@verluma/authz/actions'
import { type DataScopeType } from '@verluma/contract/enums'
import { departments, roleDepartments, roles, userRoles, users } from '@verluma/db/schema'

import { type AuthenticatedUser } from './data-scope.ts'
import { type AppError } from './errors.ts'
import { DATA_SCOPE_RANK } from './scope-plan.ts'

function resolveHighestDataScope(scopes: readonly DataScopeType[]): DataScopeType {
  let highest: DataScopeType = 'SELF_ONLY'
  for (const scope of scopes) {
    if (DATA_SCOPE_RANK[scope] > DATA_SCOPE_RANK[highest]) {
      highest = scope
    }
  }
  return highest
}

/**
 * 回源 PostgreSQL 构建完整权限主体：
 * - 非事务路径下 `users` 与 `userRoles JOIN roles` 互不依赖，使用受界并发 `concurrency: 2` 合并为 1 次 DB RTT；
 * - 处于活跃 `CurrentTx` 事务内时退回串行查询，严格遵守单事务不跨 Fiber 并发红线。
 */
function fetchPrincipalFromDb(
  db: DbServiceShape,
  userId: string,
  allowConcurrentQueries: boolean,
): Effect.Effect<AuthenticatedUser | null, AppError> {
  return Effect.gen(function* () {
    const fetchUser = db.use((d) =>
      d
        .select({
          id: users.id,
          email: users.email,
          name: users.name,
          username: users.username,
          departmentId: users.departmentId,
          activeDepartmentId: departments.id,
          departmentName: departments.name,
          status: users.status,
          isSuperAdmin: users.isSuperAdmin,
          mustChangePassword: users.mustChangePassword,
          twoFactorEnabled: users.twoFactorEnabled,
        })
        .from(users)
        .leftJoin(
          departments,
          and(eq(users.departmentId, departments.id), isNull(departments.deletedAt)),
        )
        .where(and(eq(users.id, userId), isNull(users.deletedAt)))
        .limit(1),
    )

    const fetchRoles = db.use((d) =>
      d
        .select({
          id: roles.id,
          code: roles.code,
          dataScope: roles.dataScope,
          permissions: roles.permissions,
        })
        .from(userRoles)
        .innerJoin(roles, eq(userRoles.roleId, roles.id))
        .where(
          and(eq(userRoles.userId, userId), eq(roles.status, 'active'), isNull(roles.deletedAt)),
        ),
    )

    const [userRows, roleRows] = allowConcurrentQueries
      ? yield* Effect.all([fetchUser, fetchRoles], { concurrency: 2 })
      : [yield* fetchUser, yield* fetchRoles]

    const userRow = userRows[0]
    if (!userRow) {
      return null
    }

    const mappedRoles = roleRows.map((row) => ({
      id: row.id,
      code: row.code,
      permissions: row.permissions.filter((p): p is Permission => isPermission(p)),
    }))

    const deptId = userRow.departmentId
    const activeDepartmentId = userRow.activeDepartmentId
    const roleScopes = roleRows.map((r) => r.dataScope)
    const hasDeptAndChildren = roleScopes.includes('DEPT_AND_CHILDREN')
    const hasDeptOnly = roleScopes.includes('DEPT_ONLY')
    const customRoleIds = roleRows.filter((r) => r.dataScope === 'CUSTOM').map((r) => r.id)
    const hasCustom = customRoleIds.length > 0

    let dataScope: DataScopeType = userRow.isSuperAdmin
      ? 'ALL'
      : resolveHighestDataScope(roleScopes)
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
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      username: userRow.username,
      departmentId: deptId,
      departmentName: userRow.departmentName,
      isSuperAdmin: userRow.isSuperAdmin,
      isDisabled: userRow.status === 'disabled',
      mustChangePassword: userRow.mustChangePassword,
      twoFactorEnabled: userRow.twoFactorEnabled,
      dataScope,
      visibleDepartmentIds,
      subtreeDepartmentIds,
      roles: mappedRoles,
    }
  })
}

/** 每次鉴权独立读取 PG，避免提交后版本递增失败或复用撤权前正在读取的主体。 */
export const loadPrincipalFromDb = Effect.fn('authz.loadPrincipal')(function* (userId: string) {
  const db = yield* DbService
  const activeTx = yield* CurrentTx
  return yield* fetchPrincipalFromDb(db, userId, activeTx === undefined)
})

/** 长连接只复核账号能否继续收取事件，避免周期性展开角色和部门树。 */
export const loadSseAccountState = Effect.fn('authz.loadSseAccountState')(function* (
  userId: string,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select({ status: users.status, mustChangePassword: users.mustChangePassword })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1),
  )
  return rows[0] ?? null
})
