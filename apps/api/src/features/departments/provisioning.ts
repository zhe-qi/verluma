import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import type { ApprovalOrganizationRegistration } from '#shared/approval-bindings'
import { departmentLeaders, departments, userDepartments, users } from '@verluma/db/schema'

const eligibleLeader = and(
  eq(userDepartments.isPrimary, true),
  eq(departments.status, 'active'),
  isNull(departments.deletedAt),
  eq(users.status, 'active'),
  isNull(users.deletedAt),
)

export const departmentApprovalOrganization: ApprovalOrganizationRegistration = {
  leaders: Effect.fn('departments.approvalLeaders')(function* (applicantId: string) {
    const db = yield* DbService
    const rows = yield* db.use((d) =>
      d
        .select({ leaderId: departmentLeaders.userId })
        .from(userDepartments)
        .innerJoin(departments, eq(departments.id, userDepartments.departmentId))
        .innerJoin(departmentLeaders, eq(departmentLeaders.departmentId, departments.id))
        .innerJoin(users, eq(users.id, departmentLeaders.userId))
        .where(and(eq(userDepartments.userId, applicantId), eligibleLeader))
        .orderBy(asc(departmentLeaders.userId))
        .for('share', { of: [userDepartments, departments, departmentLeaders] }),
    )
    return rows.map(({ leaderId }) => leaderId)
  }),
  matchesLeaderSql: (applicantId, leaderId) => sql`exists (
    select 1 from ${userDepartments}
    inner join ${departments} on ${departments.id} = ${userDepartments.departmentId}
    inner join ${departmentLeaders} on ${departmentLeaders.departmentId} = ${departments.id}
    inner join ${users} on ${users.id} = ${departmentLeaders.userId}
    where ${userDepartments.userId} = ${applicantId}
      and ${departmentLeaders.userId} = ${leaderId}::uuid
      and ${eligibleLeader}
  )`,
}
