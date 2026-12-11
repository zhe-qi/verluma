import { and, eq, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import type { ApprovalOrganizationRegistration } from '#shared/approval-bindings'
import { departments, userDepartments } from '@verluma/db/schema'

const eligibleDepartment = and(eq(departments.status, 'active'), isNull(departments.deletedAt))

export const departmentApprovalOrganization: ApprovalOrganizationRegistration = {
  leaders: Effect.fn('departments.approvalLeaders')(function* (applicantId: string) {
    const db = yield* DbService
    const [row] = yield* db.use((d) =>
      d
        .select({ leaderId: departments.leaderUserId })
        .from(userDepartments)
        .innerJoin(departments, eq(departments.id, userDepartments.departmentId))
        .where(and(eq(userDepartments.userId, applicantId), eligibleDepartment))
        .for('share', { of: [userDepartments, departments] }),
    )
    return row?.leaderId ? [row.leaderId] : []
  }),
  matchesLeaderSql: (applicantId, leaderId) => sql`exists (
    select 1 from ${userDepartments}
    inner join ${departments} on ${departments.id} = ${userDepartments.departmentId}
    where ${userDepartments.userId} = ${applicantId}
      and ${departments.leaderUserId} = ${leaderId}::uuid
      and ${eligibleDepartment}
  )`,
}
