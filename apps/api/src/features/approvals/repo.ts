import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { type DbServiceShape } from '#infra/db.layer'
import { activeRoleGrantSql } from '#shared/active-role-grant'
import { appError } from '#shared/errors'
import { requireReturningRow } from '#shared/sql-filters'
import { tupleKey } from '#shared/tuple-key'
import type {
  ApprovalExecutionStatus,
  ApprovalInstanceStatus,
  ApprovalNodeStatus,
} from '@verluma/contract'
import {
  approvalActiveDefinitions,
  approvalAssignments,
  approvalDefinitions,
  approvalEvents,
  approvalInstances,
  approvalNodes,
  approvalVersions,
  approvalVotes,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'

type DefinitionInsert = typeof approvalDefinitions.$inferInsert
type InstanceInsert = typeof approvalInstances.$inferInsert
export type InstanceRow = typeof approvalInstances.$inferSelect
export type NodeRow = typeof approvalNodes.$inferSelect
export type VersionRow = typeof approvalVersions.$inferSelect
function changed<T>(rows: readonly T[]) {
  return rows[0] === undefined
    ? appError(
        'CONFLICT',
        { resource: '审批变更' },
        { message: '审批记录已存在或已由其他请求更新' },
      )
    : Effect.succeed(rows[0])
}
function found<T>(rows: readonly T[]) {
  return rows[0] === undefined
    ? appError('NOT_FOUND', { resource: '审批记录' })
    : Effect.succeed(rows[0])
}
function lockApprovalKey(db: DbServiceShape, key: string, mode: 'share' | 'update') {
  // 没有生效绑定时也要锁住业务类型，确保启用与直达操作串行。
  const lock = mode === 'share' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`
  return db.use((d) => d.execute(sql`select ${lock}(hashtextextended(${key}, 0))`))
}

export function approvalRepo(db: DbServiceShape) {
  return {
    definition: (id: string, lockMode: 'share' | 'update' = 'update') =>
      db
        .use((d) =>
          d.select().from(approvalDefinitions).where(eq(approvalDefinitions.id, id)).for(lockMode),
        )
        .pipe(Effect.flatMap(found)),
    lockBusinessType: (businessType: string, mode: 'share' | 'update') =>
      lockApprovalKey(db, tupleKey('approval-business-type', businessType), mode),
    activeDefinitionId: (businessType: string) =>
      db
        .use((d) =>
          d
            .select({ id: approvalActiveDefinitions.definitionId })
            .from(approvalActiveDefinitions)
            .where(eq(approvalActiveDefinitions.businessType, businessType)),
        )
        .pipe(Effect.map(([row]) => row?.id)),
    bindDefinition: (businessType: string, definitionId: string) =>
      db.use((d) =>
        d
          .insert(approvalActiveDefinitions)
          .values({ businessType, definitionId })
          .onConflictDoUpdate({
            target: approvalActiveDefinitions.businessType,
            set: { definitionId },
          }),
      ),
    unbindDefinition: (businessType: string, definitionId: string) =>
      db.use((d) =>
        d
          .delete(approvalActiveDefinitions)
          .where(
            and(
              eq(approvalActiveDefinitions.businessType, businessType),
              eq(approvalActiveDefinitions.definitionId, definitionId),
            ),
          ),
      ),
    hasPendingBusiness: (businessType: string, businessId: string, format?: 'uuid') =>
      lockApprovalKey(
        db,
        tupleKey('approval-business-instance', businessType, businessId),
        'update',
      ).pipe(
        Effect.andThen(
          db.use((d) =>
            d
              .select({ id: approvalInstances.id })
              .from(approvalInstances)
              .where(
                and(
                  inArray(
                    approvalInstances.definitionId,
                    d
                      .select({ id: approvalDefinitions.id })
                      .from(approvalDefinitions)
                      .where(eq(approvalDefinitions.businessType, businessType)),
                  ),
                  format === 'uuid'
                    ? sql`lower(${approvalInstances.businessId}) = ${businessId}`
                    : eq(approvalInstances.businessId, businessId),
                  sql`${approvalInstances.status} = 'pending'`,
                ),
              )
              .limit(1),
          ),
        ),
        Effect.map((rows) => rows.length > 0),
      ),
    createDefinition: (v: DefinitionInsert) =>
      db
        .use((d) => d.insert(approvalDefinitions).values(v).returning())
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '审批草稿'))),
    updateDefinition: (id: string, revision: number, v: Partial<DefinitionInsert>) =>
      db
        .use((d) =>
          d
            .update(approvalDefinitions)
            .set({ ...v, revision: revision + 1 })
            .where(and(eq(approvalDefinitions.id, id), eq(approvalDefinitions.revision, revision)))
            .returning(),
        )
        .pipe(Effect.flatMap(changed)),
    deleteDraft: (id: string, revision: number) =>
      db
        .use((d) =>
          d
            .delete(approvalDefinitions)
            .where(
              and(
                eq(approvalDefinitions.id, id),
                eq(approvalDefinitions.revision, revision),
                isNull(approvalDefinitions.publishedVersion),
              ),
            )
            .returning(),
        )
        .pipe(Effect.flatMap(changed)),
    createVersion: (v: typeof approvalVersions.$inferInsert) =>
      db
        .use((d) => d.insert(approvalVersions).values(v).returning())
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '审批版本'))),
    version: (definitionId: string, version: number) =>
      db
        .use((d) =>
          d
            .select()
            .from(approvalVersions)
            .where(
              and(
                eq(approvalVersions.definitionId, definitionId),
                eq(approvalVersions.version, version),
              ),
            ),
        )
        .pipe(Effect.flatMap(found)),
    insertInstance: (v: InstanceInsert) =>
      db
        .use((d) => d.insert(approvalInstances).values(v).onConflictDoNothing().returning())
        .pipe(Effect.flatMap(changed)),
    // 撤回为不可逆终态；重提仅需读快照，避免先锁发起人再锁原实例。
    resubmission: (id: string) =>
      db
        .use((d) => d.select().from(approvalInstances).where(eq(approvalInstances.id, id)))
        .pipe(Effect.flatMap(found)),
    instance: (id: string) =>
      db
        .use((d) =>
          d.select().from(approvalInstances).where(eq(approvalInstances.id, id)).for('update'),
        )
        .pipe(Effect.flatMap(found)),
    changeInstance: (
      id: string,
      from: ApprovalInstanceStatus,
      v: Partial<InstanceInsert>,
      executionStatus?: ApprovalExecutionStatus,
    ) =>
      db
        .use((d) =>
          d
            .update(approvalInstances)
            .set(v)
            .where(
              and(
                eq(approvalInstances.id, id),
                eq(approvalInstances.status, from),
                executionStatus
                  ? eq(approvalInstances.executionStatus, executionStatus)
                  : undefined,
              ),
            )
            .returning(),
        )
        .pipe(Effect.flatMap(changed)),
    node: (instanceId: string, id: string) =>
      db
        .use((d) =>
          d
            .select()
            .from(approvalNodes)
            .where(and(eq(approvalNodes.instanceId, instanceId), eq(approvalNodes.id, id)))
            .for('update'),
        )
        .pipe(Effect.flatMap(found)),
    createNode: (v: typeof approvalNodes.$inferInsert) =>
      db
        .use((d) => d.insert(approvalNodes).values(v).returning())
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '审批节点'))),
    changeNode: (id: string, status: ApprovalNodeStatus) =>
      db
        .use((d) =>
          d
            .update(approvalNodes)
            .set({ status })
            .where(and(eq(approvalNodes.id, id), eq(approvalNodes.status, 'active')))
            .returning(),
        )
        .pipe(Effect.flatMap(changed)),
    markReminded: (id: string, now: Temporal.Instant) =>
      db
        .use((d) =>
          d
            .update(approvalNodes)
            .set({ lastRemindedAt: now })
            .where(and(eq(approvalNodes.id, id), eq(approvalNodes.status, 'active')))
            .returning(),
        )
        .pipe(Effect.flatMap(changed)),
    activePeople: (ids: readonly string[]) =>
      db.use((d) =>
        d
          .select({ id: users.id })
          .from(users)
          .where(
            and(inArray(users.id, [...ids]), isNull(users.deletedAt), eq(users.status, 'active')),
          )
          .orderBy(asc(users.id)),
      ),
    rolePeople: (roleId: string, only?: string) =>
      db.use((d) => {
        const query = d
          .select({ id: users.id })
          .from(userRoles)
          .innerJoin(roles, eq(roles.id, userRoles.roleId))
          .innerJoin(users, eq(users.id, userRoles.userId))
          .where(
            and(
              eq(roles.id, roleId),
              activeRoleGrantSql(),
              eq(users.status, 'active'),
              isNull(users.deletedAt),
              only ? eq(users.id, only) : undefined,
            ),
          )
          .orderBy(asc(users.id))
        // 指派是进入节点时的快照，表决时才锁住仍有效的本人角色绑定。
        return only ? query.for('share', { of: userRoles }) : query
      }),
    assign: (nodeId: string, ids: readonly string[]) =>
      Effect.gen(function* () {
        // 角色人数可能超过单条 INSERT 的参数上限。串行分批使所有指派仍属于当前事务。
        for (let offset = 0; offset < ids.length; offset += 1000) {
          yield* db.use((d) =>
            d
              .insert(approvalAssignments)
              .values(ids.slice(offset, offset + 1000).map((userId) => ({ userId, nodeId }))),
          )
        }
      }),
    assigned: (nodeId: string, userId: string) =>
      db
        .use((d) =>
          d
            .select({ userId: approvalAssignments.userId })
            .from(approvalAssignments)
            .where(
              and(eq(approvalAssignments.nodeId, nodeId), eq(approvalAssignments.userId, userId)),
            ),
        )
        .pipe(Effect.map((rows) => rows.length === 1)),
    awaitingVotes: (nodeId: string) =>
      db.use((d) =>
        d
          .select({ id: approvalAssignments.userId })
          .from(approvalAssignments)
          .leftJoin(
            approvalVotes,
            and(
              eq(approvalVotes.nodeId, approvalAssignments.nodeId),
              eq(approvalVotes.userId, approvalAssignments.userId),
            ),
          )
          .where(and(eq(approvalAssignments.nodeId, nodeId), isNull(approvalVotes.userId))),
      ),
    vote: (v: typeof approvalVotes.$inferInsert) =>
      db
        .use((d) =>
          d
            .insert(approvalVotes)
            .values(v)
            .onConflictDoNothing()
            .returning({ id: approvalVotes.nodeId }),
        )
        .pipe(Effect.flatMap(changed)),
    voteCounts: (nodeId: string) =>
      db
        .use((d) =>
          d
            .select({
              approved: sql<number>`count(*) filter (where ${approvalVotes.decision} = 'approve')::int`,
              remaining: sql<number>`count(*) filter (where ${approvalVotes.userId} is null)::int`,
            })
            .from(approvalAssignments)
            .leftJoin(
              approvalVotes,
              and(
                eq(approvalVotes.nodeId, approvalAssignments.nodeId),
                eq(approvalVotes.userId, approvalAssignments.userId),
              ),
            )
            .where(eq(approvalAssignments.nodeId, nodeId)),
        )
        .pipe(Effect.map(([row]) => row!)),
    executionFailureCount: (instanceId: string) =>
      db.use((d) =>
        d.$count(
          approvalEvents,
          and(
            eq(approvalEvents.instanceId, instanceId),
            eq(approvalEvents.kind, 'executionFailed'),
          ),
        ),
      ),
    event: (v: typeof approvalEvents.$inferInsert) =>
      db
        .use((d) => d.insert(approvalEvents).values(v).returning({ id: approvalEvents.id }))
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '审批事件'))),
  }
}
