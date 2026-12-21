import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { Effect, Option } from 'effect'

import { DbService } from '#infra/db.layer'
import type { Permission } from '@verluma/contract/permissions'
import { roles, userNotifications, userRoles, users } from '@verluma/db/schema'

import type { AppError } from './errors.ts'
import { ModuleRegistry, type CoreRouterServices } from './module-manifest.ts'
import { reauthorizeLockedActor } from './principal-loader.ts'

export interface ApprovalBusinessRegistration {
  readonly businessType: string
  readonly make: Effect.Effect<
    {
      readonly businessIdFormat?: 'uuid'
      readonly fields: readonly string[]
      readonly prepare: (input: { businessId: string; actorId: string }) => Effect.Effect<
        {
          businessVersion: string
          summary: string
          fields: Record<string, number>
        },
        AppError
      >
      /** 在审批实例入库后、推进节点前绑定本轮业务快照。 */
      readonly bind?: (input: {
        resubmissionOf: string | null
        instanceId: string
        businessId: string
        businessVersion: string
        applicantId: string
      }) => Effect.Effect<void, AppError>
      readonly execute: (input: {
        instanceId: string
        businessId: string
        businessVersion: string
        applicantId: string
        result: 'approved' | 'rejected' | 'withdrawn' | 'expired'
      }) => Effect.Effect<void, AppError>
    },
    never,
    CoreRouterServices
  >
}

export interface ApprovalOrganizationRegistration {
  readonly leaders: (applicantId: string) => Effect.Effect<readonly string[], AppError, DbService>
  readonly matchesLeaderSql: (applicantId: AnyPgColumn, leaderId: string) => SQL
}

/** 与账号绑定变更及角色策略变更互斥，当前事务内随后复验 Cedar。 */
export const lockApprovalBusinessActor = Effect.fn('approvals.lockBusinessActor')(function* (
  userId: string,
  permission: Permission,
) {
  const db = yield* DbService
  yield* db.use((d) =>
    d.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update'),
  )
  yield* db.use((d) =>
    d
      .select({ id: roles.id })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(and(eq(userRoles.userId, userId), isNull(roles.deletedAt)))
      .orderBy(asc(roles.id))
      .for('share', { of: roles }),
  )
  return yield* reauthorizeLockedActor(userId, permission)
})

/** 审批模块裁剪后，业务使用原有入口。已安装时查询实时生效的流程绑定。 */
export const requiresApproval = Effect.fnUntraced(function* (businessType: string) {
  const registry = yield* Effect.serviceOption(ModuleRegistry)
  const policy = Option.getOrUndefined(registry)?.approvalRequirement
  return policy ? yield* policy(businessType) : false
})

export const INBOX_CHANNEL_KEY = '_inboxChannel'
export const APPROVAL_INBOX_CHANNEL = 'approval'

export function inboxChannelFilter(channel: 'default' | typeof APPROVAL_INBOX_CHANNEL = 'default') {
  const storedChannel = sql`${userNotifications.meta}->>${INBOX_CHANNEL_KEY}`
  return channel === APPROVAL_INBOX_CHANNEL
    ? sql`${storedChannel} = ${APPROVAL_INBOX_CHANNEL}`
    : sql`${storedChannel} is distinct from ${APPROVAL_INBOX_CHANNEL}`
}
