import { and, asc, count, desc, eq, gt, inArray, isNull } from 'drizzle-orm'
import { Clock, Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListSessionsInput } from '@verluma/contract'
import { instantToDate, dateToInstant } from '@verluma/db/columns'
import {
  departments,
  loginLogs,
  roleDepartments,
  roles,
  sessions,
  userRoles,
  users,
} from '@verluma/db/schema'

function domainSession(session: typeof sessions.$inferSelect) {
  return {
    ...session,
    expiresAt: dateToInstant(session.expiresAt),
    createdAt: dateToInstant(session.createdAt),
    updatedAt: dateToInstant(session.updatedAt),
  }
}

const SESSION_SORT_COLUMNS = {
  expiresAt: sessions.expiresAt,
  createdAt: sessions.createdAt,
} as const

export const listActiveSessionsRepo = Effect.fnUntraced(function* (
  input: ListSessionsInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const scopeFilter = toScopeSql(scope, {
    departmentIdCol: users.departmentId,
    ownerIdCol: users.id,
  })
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)

  const whereClause = and(
    gt(sessions.expiresAt, instantToDate(now)),
    scopeFilter,
    input.userId ? eq(sessions.userId, input.userId) : undefined,
    keywordFilter(input.keyword, [
      users.name,
      users.username,
      users.email,
      sessions.ipAddress,
      sessions.userAgent,
    ]),
  )
  const orderCol = SESSION_SORT_COLUMNS[input.sortBy ?? 'createdAt']
  const orderExpr = input.sortOrder === 'desc' ? desc(orderCol) : asc(orderCol)

  const rawEntries = yield* db.use((d) =>
    d
      .select({
        session: sessions,
        userName: users.name,
        username: users.username,
        userEmail: users.email,
        departmentId: users.departmentId,
        totalCount: windowTotalCountSql(),
      })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(whereClause)
      .orderBy(orderExpr, asc(sessions.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )

  return yield* resolveWindowPage(
    rawEntries.map((entry) => ({
      row: {
        session: domainSession(entry.session),
        userName: entry.userName,
        username: entry.username,
        userEmail: entry.userEmail,
        departmentId: entry.departmentId,
      },
      totalCount: entry.totalCount,
    })),
    input.page,
    () =>
      db
        .use((d) =>
          d
            .select({ total: count() })
            .from(sessions)
            .innerJoin(users, eq(sessions.userId, users.id))
            .where(whereClause),
        )
        .pipe(Effect.map(([row]) => Number(row?.total ?? 0))),
  )
})

export const findSessionWithUserByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
  const [target] = yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .innerJoin(sessions, eq(sessions.userId, users.id))
      .where(
        and(
          eq(sessions.id, id),
          gt(sessions.expiresAt, instantToDate(now)),
          isNull(users.deletedAt),
        ),
      )
      .for('update', { of: users }),
  )
  if (!target) {
    return null
  }
  const rows = yield* db.use((d) =>
    d
      .select({
        session: sessions,
        userName: users.name,
        username: users.username,
        departmentId: users.departmentId,
        isSuperAdmin: users.isSuperAdmin,
      })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(
        and(
          eq(sessions.id, id),
          eq(users.id, target.id),
          gt(sessions.expiresAt, instantToDate(now)),
          isNull(users.deletedAt),
        ),
      )
      .limit(1),
  )
  const found = rows[0]
  if (!found) {
    return null
  }
  const roleRows = yield* db.use((d) =>
    d
      .select({
        id: roles.id,
        dataScope: roles.dataScope,
        permissions: roles.permissions,
      })
      .from(userRoles)
      .innerJoin(roles, eq(userRoles.roleId, roles.id))
      .where(
        and(
          eq(userRoles.userId, found.session.userId),
          eq(roles.status, 'active'),
          isNull(roles.deletedAt),
        ),
      ),
  )

  // 一次批量补齐所有角色的自定义部门绑定，供 `evaluateTargetUserAuthority` 对 CUSTOM 范围
  // 做 fail-closed 双向防越级校验（软删部门视为不可见，绝不计入自定义范围）
  const departmentIdsByRole = new Map<string, string[]>()
  const roleIds = roleRows.map((role) => role.id)
  if (roleIds.length > 0) {
    const customRows = yield* db.use((d) =>
      d
        .select({ roleId: roleDepartments.roleId, departmentId: roleDepartments.departmentId })
        .from(roleDepartments)
        .innerJoin(
          departments,
          and(eq(roleDepartments.departmentId, departments.id), isNull(departments.deletedAt)),
        )
        .where(inArray(roleDepartments.roleId, roleIds)),
    )
    for (const row of customRows) {
      const ids = departmentIdsByRole.get(row.roleId) ?? []
      ids.push(row.departmentId)
      departmentIdsByRole.set(row.roleId, ids)
    }
  }

  const targetRoles = roleRows.map((role) => ({
    ...role,
    customDepartmentIds: departmentIdsByRole.get(role.id) ?? [],
  }))
  return { ...found, session: domainSession(found.session), targetRoles }
})

export const deleteSessionByIdRepo = Effect.fnUntraced(function* (id: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d.delete(sessions).where(eq(sessions.id, id)).returning({ id: sessions.id }),
  )
  return rows[0] ?? null
})

/** 记录管理员强制踢出下线事件到专用 `login_logs` 表（与审计日志并行留存安全事件） */
export const insertSessionRevokedLoginLogRepo = Effect.fnUntraced(function* (entry: {
  readonly userId: string
  readonly username: string
  readonly userName: string
  readonly departmentId: string | null
  readonly ipAddress: string | null
  readonly userAgent: string | null
  readonly traceId: string
}) {
  const db = yield* DbService
  yield* db.use((d) =>
    d.insert(loginLogs).values({
      userId: entry.userId,
      username: entry.username,
      userName: entry.userName,
      departmentId: entry.departmentId,
      eventType: 'session_revoked',
      status: 'success',
      failureReason: '管理员强制踢出下线',
      ipAddress: entry.ipAddress,
      userAgent: entry.userAgent,
      traceId: entry.traceId,
    }),
  )
})
