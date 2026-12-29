import { and, asc, count, countDistinct, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { DbService } from '#infra/db.layer'
import { activeRoleGrantSql } from '#shared/active-role-grant'
import { toScopeSql, type DataScopePlan } from '#shared/scope-sql'
import { usersInDepartments } from '#shared/scope-strategy'
import { auditLogs, roles, userRoles, users } from '@verluma/db/schema'

import { scopeStrategy } from '../../composition/scope-strategy.gen.ts'
import type { AiOrgMetric } from './ai.logic.ts'

function auditScopeSql(scope: DataScopePlan) {
  return toScopeSql(scope, {
    departmentIdCol: auditLogs.departmentId,
    ownerIdCol: auditLogs.actorId,
  })
}

function userScopeSql(scope: DataScopePlan) {
  return and(
    isNull(users.deletedAt),
    toScopeSql(scope, { departmentFilter: usersInDepartments, ownerIdCol: users.id }),
  )
}

/** 按当前主体的数据范围聚合组织指标。 */
export const queryOrgMetricsRepo = Effect.fnUntraced(function* (
  metric: AiOrgMetric,
  scope: DataScopePlan,
  since: Temporal.Instant,
  until: Temporal.Instant,
) {
  const db = yield* DbService
  const groupCount = count()
  const distinctUsers = countDistinct(users.id)
  const total = sql<number>`sum(count(*)) over ()`.mapWith(Number)
  return yield* match(metric)
    .with('users_by_status', () =>
      db.use((d) =>
        d
          .select({ key: users.status, label: users.status, count: groupCount, total })
          .from(users)
          .where(userScopeSql(scope))
          .groupBy(users.status)
          .orderBy(desc(groupCount), asc(users.status)),
      ),
    )
    .with('users_by_department', () => scopeStrategy?.countMembers(scope) ?? Effect.succeed([]))
    .with('audit_by_action', () =>
      db.use((d) =>
        d
          .select({ key: auditLogs.action, label: auditLogs.action, count: groupCount, total })
          .from(auditLogs)
          .where(
            and(
              gte(auditLogs.createdAt, since),
              lt(auditLogs.createdAt, until),
              auditScopeSql(scope),
            ),
          )
          .groupBy(auditLogs.action)
          .orderBy(desc(groupCount), asc(auditLogs.action))
          .limit(50),
      ),
    )
    .with('users_by_role', () =>
      db.use((d) =>
        Effect.gen(function* () {
          // 同一 SQL 快照分别对每角色和全集去重，一人多角色不会放大总人数。
          const rows = yield* d
            .select({
              key: roles.id,
              label: roles.name,
              code: roles.code,
              grandTotal: sql<boolean>`grouping(${roles.id}) = 1`,
              count: distinctUsers,
            })
            .from(users)
            .innerJoin(userRoles, eq(userRoles.userId, users.id))
            .innerJoin(roles, eq(roles.id, userRoles.roleId))
            .where(
              and(
                userScopeSql(scope),
                activeRoleGrantSql(),
                sql`(${userRoles.departmentId} is null or ${toScopeSql(scope, { departmentIdCol: userRoles.departmentId, ownerIdCol: users.id }) ?? sql`true`})`,
              ),
            )
            .groupBy(sql`grouping sets ((${roles.id}, ${roles.name}, ${roles.code}), ())`)
            .orderBy(desc(distinctUsers), asc(roles.id))
          const userCount = rows.find((row) => row.grandTotal)?.count ?? 0
          return rows.flatMap(({ grandTotal, ...row }) =>
            grandTotal ? [] : [{ ...row, total: userCount }],
          )
        }),
      ),
    )
    .exhaustive()
})
