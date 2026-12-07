import { and, asc, count, desc, eq, gt, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { userDepartmentId, loadRoleDepartmentIds } from '#shared/scope-strategy'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { type ListSessionsInput } from '@verluma/contract'
import { instantToDate, dateToInstant } from '@verluma/db/columns'
import { loginLogs, roles, sessions, userRoles, users } from '@verluma/db/schema'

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
    departmentIdCol: userDepartmentId,
    ownerIdCol: users.id,
  })
  const now = yield* currentInstant

  const whereClause = and(
    gt(sessions.expiresAt, instantToDate(now)),
    isNull(users.deletedAt),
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
        departmentId: userDepartmentId,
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
  const now = yield* currentInstant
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
        departmentId: userDepartmentId,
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
      .where(and(eq(userRoles.userId, found.session.userId), isNull(roles.deletedAt))),
  )

  const customRoleIds = roleRows
    .filter((role) => role.dataScope === 'CUSTOM')
    .map((role) => role.id)
  const departmentIdsByRole = yield* loadRoleDepartmentIds(customRoleIds)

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
  const [inserted] = yield* db.use((d) =>
    d
      .insert(loginLogs)
      .values({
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
      })
      .returning(),
  )
  return inserted ?? null
})
