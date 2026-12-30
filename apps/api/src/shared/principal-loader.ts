import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Effect, Option } from 'effect'
import { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService, type DbServiceShape } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { RedisService } from '#infra/redis.layer'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { isPermission, type Permission } from '@verluma/authz/actions'
import { RoleSchema } from '@verluma/contract'
import { DataScopeTypeSchema, type DataScopeType } from '@verluma/contract/enums'
import { roles, userRoles, users } from '@verluma/db/schema'

import { scopeStrategy } from '../composition/scope-strategy.gen.ts'
import { activeRoleGrantSql } from './active-role-grant.ts'
import { toAuthzPrincipalSlice, type AuthenticatedUser } from './data-scope/access.ts'
import { isDataScopeReachable } from './data-scope/plan.ts'
import { userDepartment, userDepartmentId, userDepartmentIds } from './data-scope/strategy.ts'
import { appError, type AppError } from './errors.ts'
import { hasMandatoryEnrollment, requiresTwoFactor } from './two-factor-policy.ts'

interface PrincipalRoleRow {
  readonly id: string
  readonly code: string
  readonly departmentId: string | null
  readonly source: string
  readonly sourceId: string
  readonly dataScope: DataScopeType
  readonly scopeOverrides: unknown
  readonly permissions: unknown
}

const activeRolesProjection = (includeScopes: boolean) => sql<readonly PrincipalRoleRow[]>`coalesce(
  (select jsonb_agg(jsonb_build_object(
    'id', r.id,
    'code', r.code,
    'departmentId', ur.department_id,
    'source', ur.source,
    'sourceId', ur.source_id,
    'dataScope', r.data_scope,
    'scopeOverrides', ${includeScopes ? sql`r.scope_overrides` : sql`'[]'::jsonb`},
    'permissions', r.permissions
  ))
  from ${userRoles} ur
  inner join ${roles} r on ur.role_id = r.id
  where ur.user_id = ${users}.id
    and ${activeRoleGrantSql(sql`ur`, sql`r`)}),
  '[]'::jsonb
)`

const mapPrincipalRoles = Effect.fnUntraced(function* (
  roleRows: readonly PrincipalRoleRow[],
  membership: {
    subtreeDeptIds: Record<string, string[]>
    customDeptIds: Record<string, string[]>
    overrideDeptIds: readonly string[]
  } | null,
) {
  const validOverrides = new Set(membership?.overrideDeptIds)
  // 部门授权已按任职过滤。未安装部门模块时，独立自定义授权仍只展示本人。
  const normalize = (scope: DataScopeType): DataScopeType =>
    !scopeStrategy && scope !== 'ALL' ? 'SELF_ONLY' : scope
  const mappedRoles: AuthenticatedUser['roles'][number][] = []
  for (const row of roleRows) {
    if (
      !Array.isArray(row.permissions) ||
      !row.permissions.every(
        (permission): permission is Permission =>
          typeof permission === 'string' && isPermission(permission),
      )
    ) {
      return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
        why: `角色 ${row.id} 的权限配置包含无效权限`,
      })
    }
    const permissions = row.permissions
    const overrides = RoleSchema.shape.scopeOverrides.safeParse(row.scopeOverrides)
    if (
      !overrides.success ||
      overrides.data.some((item) => !permissions.includes(item.permission))
    ) {
      return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
        why: `角色 ${row.id} 的单项范围配置无效`,
      })
    }
    mappedRoles.push({
      id: row.id,
      code: row.code,
      departmentId: row.departmentId,
      source: row.source,
      sourceId: row.sourceId,
      subtreeDepartmentIds:
        row.departmentId &&
        (row.dataScope === 'DEPT_AND_CHILDREN' ||
          overrides.data.some(({ dataScope }) => dataScope === 'DEPT_AND_CHILDREN'))
          ? (membership?.subtreeDeptIds[row.departmentId] ?? [])
          : [],
      permissions,
      dataScope: normalize(row.dataScope),
      customDepartmentIds: membership?.customDeptIds[row.id] ?? [],
      scopeOverrides: overrides.data.map((item) => {
        const ids = item.customDepartmentIds.filter((id) => validOverrides.has(id))
        return {
          permission: item.permission,
          dataScope:
            item.dataScope === 'CUSTOM' && !ids.length ? 'SELF_ONLY' : normalize(item.dataScope),
          customDepartmentIds: ids,
        }
      }),
    })
  }

  return mappedRoles
})

/** 全局动作只依赖账号与活跃角色。批量复核不需为每人加载部门树。 */
export const loadActiveActionPrincipals = Effect.fn('authz.loadActiveActionPrincipals')(function* (
  ids: readonly string[],
) {
  const db = yield* DbService
  const principals = []
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const batch = ids.slice(offset, offset + 1000)
    const rows = yield* db.use((d) =>
      d
        .select({
          id: users.id,
          isSuperAdmin: users.isSuperAdmin,
          roles: activeRolesProjection(false),
        })
        .from(users)
        .where(
          and(
            inArray(users.id, batch),
            isNull(users.deletedAt),
            eq(users.status, 'active'),
            eq(users.mustChangePassword, false),
          ),
        ),
    )
    for (const row of rows) {
      principals.push({
        id: row.id,
        isSuperAdmin: row.isSuperAdmin,
        isDisabled: false,
        roles: yield* mapPrincipalRoles(row.roles, null),
      })
    }
  }
  return principals
})

/** 单条 SQL 语句加载主体、活跃角色及部门范围，由 PostgreSQL 语句级快照保证一致性。 */
function fetchPrincipalFromDb(
  db: DbServiceShape,
  userId: string,
): Effect.Effect<AuthenticatedUser | null, AppError> {
  return Effect.gen(function* () {
    const scopeSql = scopeStrategy?.principalScopeSql(sql`${userId}`) ?? {
      subtreeDeptIds: sql<Record<string, string[]>>`'{}'::jsonb`,
      customDeptIds: sql<Record<string, string[]>>`'{}'::jsonb`,
      overrideDeptIds: sql<string[]>`'[]'::jsonb`,
    }

    const [userRow] = yield* db.use((d) =>
      d
        .select({
          id: users.id,
          email: users.email,
          name: users.name,
          username: users.username,
          enterpriseManaged: users.enterpriseManaged,
          departmentId: userDepartmentId,
          departmentIds: userDepartmentIds,
          department: userDepartment,
          status: users.status,
          isSuperAdmin: users.isSuperAdmin,
          mustChangePassword: users.mustChangePassword,
          twoFactorEnabled: users.twoFactorEnabled,
          roles: activeRolesProjection(true),
          overrideDeptIds: scopeSql.overrideDeptIds,
          subtreeDeptIds: scopeSql.subtreeDeptIds,
          customDeptIds: scopeSql.customDeptIds,
        })
        .from(users)
        .where(and(eq(users.id, userId), isNull(users.deletedAt)))
        .limit(1),
    )

    if (!userRow) {
      return null
    }

    const mappedRoles = yield* mapPrincipalRoles(userRow.roles, userRow)

    return {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      username: userRow.username,
      enterpriseManaged: userRow.enterpriseManaged,
      departmentId: userRow.departmentId,
      departmentName: userRow.department?.name ?? null,
      departmentIds: userRow.departmentIds,
      isSuperAdmin: userRow.isSuperAdmin,
      isDisabled: userRow.status === 'disabled',
      mustChangePassword: userRow.mustChangePassword,
      twoFactorEnabled: userRow.twoFactorEnabled,
      roles: mappedRoles,
    }
  })
}

const PRINCIPAL_CACHE_TTL_SECONDS = 60

const CachedPermissionSchema = z.custom<Permission>(
  (value) => typeof value === 'string' && isPermission(value),
)

/** 缓存主体按显式 Schema 反序列化：Redis 中损坏或被篡改的数据一律视为未命中并回源 PG。 */
const CachedPrincipalSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  name: z.string(),
  username: z.string().nullable().optional(),
  departmentId: z.string().nullable(),
  departmentName: z.string().nullable().optional(),
  isSuperAdmin: z.boolean(),
  isDisabled: z.boolean(),
  enterpriseManaged: z.boolean(),
  mustChangePassword: z.boolean().optional(),
  twoFactorEnabled: z.boolean().optional(),
  departmentIds: z.array(z.string()),
  roles: z.array(
    z
      .object({
        id: z.string(),
        code: z.string(),
        departmentId: z.string().nullable(),
        source: z.literal('manual'),
        sourceId: z.string().min(1),
        subtreeDepartmentIds: z.array(z.string()),
        permissions: z.array(CachedPermissionSchema),
        dataScope: DataScopeTypeSchema,
        customDepartmentIds: z.array(z.string()),
        scopeOverrides: RoleSchema.shape.scopeOverrides,
      })
      .refine((role) =>
        role.scopeOverrides.every((item) => role.permissions.includes(item.permission)),
      ),
  ),
})

function parseCachedPrincipal(raw: string, expectedUserId: string): AuthenticatedUser | null {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = CachedPrincipalSchema.safeParse(json)
  if (!parsed.success || parsed.data.id !== expectedUserId) {
    return null
  }
  const principal = parsed.data
  return isDataScopeReachable(principal, scopeStrategy !== undefined) ? principal : null
}

/**
 * 读路径优先走 Redis 版本化主体缓存（`verlumaGetPrincipalCache`），未命中/损坏/Redis 不可用时回源 PG
 * 并按读前版本号回填。事务、危险操作及强制绑定策略下直读数据库，避免短暂使用旧角色或旧验证状态。
 */
export const loadPrincipalFromDb = Effect.fn('authz.loadPrincipal')(function* (
  userId: string,
  fresh = false,
) {
  const db = yield* DbService
  const activeTx = yield* CurrentTx
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(EnvService))
  if (fresh || activeTx !== undefined || hasMandatoryEnrollment(policy)) {
    return yield* fetchPrincipalFromDb(db, userId)
  }

  const maybeRedis = yield* Effect.serviceOption(RedisService)
  if (Option.isNone(maybeRedis)) {
    return yield* fetchPrincipalFromDb(db, userId)
  }

  const redis = maybeRedis.value
  const cached = yield* redis.getPrincipalCache(userId).pipe(Effect.option)
  if (Option.isSome(cached) && cached.value.raw !== null) {
    const parsed = parseCachedPrincipal(cached.value.raw, userId)
    if (parsed !== null) {
      return parsed
    }
  }

  const principal = yield* fetchPrincipalFromDb(db, userId)
  if (principal !== null && Option.isSome(cached)) {
    // 外部来源的到期时间可能早于缓存 TTL，必须逐次按数据库时间核验。
    if (principal.roles.some(({ source }) => source !== 'manual')) {
      return principal
    }
    const raw = JSON.stringify(principal)
    // 超大部门树或大量例外配置只用于本次请求，避免挤占共享缓存。
    if (raw.length > 128 * 1024) {
      return principal
    }
    yield* (
      redis
        .set(cached.value.key, raw, PRINCIPAL_CACHE_TTL_SECONDS)
        // 忽略原因：已从数据库取得主体，缓存回填失败不影响本次结果。
        .pipe(Effect.ignore)
    )
  }
  return principal
})

/** 写路径锁定操作者与目标行后，在同一事务内复核当前主体及功能权限。 */
export const reauthorizeLockedActor = Effect.fn('authz.reauthorizeLockedActor')(function* (
  userId: string,
  action: Permission,
) {
  const tx = yield* CurrentTx
  if (!tx) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '复核写操作权限必须在持有操作者行锁的事务内执行',
    })
  }
  return yield* reauthorizeActor(userId, action)
})

/** 签发下载链接或代用户执行任务前，直接复核账号状态与权限，避免沿用旧会话权限。 */
const reauthorizeActor = Effect.fn('authz.reauthorizeActor')(function* (
  userId: string,
  action: Permission,
) {
  const db = yield* DbService
  const actor = yield* fetchPrincipalFromDb(db, userId)
  if (!actor) {
    return yield* appError('UNAUTHORIZED')
  }
  if (actor.isDisabled) {
    return yield* appError('ACCOUNT_DISABLED')
  }
  if (actor.mustChangePassword) {
    return yield* appError('PASSWORD_CHANGE_REQUIRED')
  }
  if (
    !actor.twoFactorEnabled &&
    requiresTwoFactor(actor, Option.getOrUndefined(yield* Effect.serviceOption(EnvService)))
  ) {
    return yield* appError('TWO_FACTOR_REQUIRED')
  }
  const authz = yield* AuthzService
  yield* authz.authorize({
    principal: toAuthzPrincipalSlice(actor),
    action,
    resource: GLOBAL_RESOURCE,
  })
  return actor
})

/** 长连接和个人资料更新只需复核账号状态及双因素认证要求，无需展开角色和部门树。 */
export const loadAccountAccessState = Effect.fn('authz.loadAccountAccessState')(function* (
  userId: string,
) {
  const db = yield* DbService
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(EnvService))
  const enforcedRoles = policy?.AUTH_2FA_ROLES ?? []
  const rows = yield* db.use((d) =>
    d
      .select({
        status: users.status,
        mustChangePassword: users.mustChangePassword,
        twoFactorEnabled: users.twoFactorEnabled,
        isSuperAdmin: users.isSuperAdmin,
        enterpriseManaged: users.enterpriseManaged,
        roleRequired: enforcedRoles.length
          ? sql<boolean>`exists(
          select 1 from ${userRoles} ur join ${roles} r on ur.role_id=r.id
          where ur.user_id=${users}.id and ${activeRoleGrantSql(sql`ur`, sql`r`)} and r.code in ${enforcedRoles}
        )`
          : sql<boolean>`false`,
      })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1),
  )
  const row = rows[0]
  return row
    ? {
        status: row.status,
        mustChangePassword: row.mustChangePassword,
        enrollmentRequired:
          !row.twoFactorEnabled &&
          (row.roleRequired || requiresTwoFactor({ ...row, roles: [] }, policy)),
      }
    : null
})
// module:exports
export { reauthorizeActor }
// endmodule
