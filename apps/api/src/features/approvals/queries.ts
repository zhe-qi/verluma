import { and, asc, count, desc, eq, getColumns, inArray, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'
import type { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService, type DrizzleDb } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { appError, type AppError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createRowMapper } from '#shared/row-types'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  ApprovalDefinitionSchema,
  ApprovalDefinitionSummarySchema,
  ApprovalEventSchema,
  ApprovalInstanceSummarySchema,
  ApprovalVersionSchema,
  buildCursorPage,
  buildOffsetPage,
  decodeCursor,
  type ApprovalDetail,
  type ApprovalNodeSchema,
  type ApprovalPageInputSchema,
  type ApprovalTableInputSchema,
  type ListApprovalInstancesSchema,
  type ListApprovalVersionsSchema,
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
} from '@verluma/db/schema'

import { ApprovalBusinessAdapters, ApprovalOrganization } from './ports.ts'

type PageInput = z.output<typeof ApprovalPageInputSchema>
type Node = z.output<typeof ApprovalNodeSchema>

const mapDefinition = createRowMapper(ApprovalDefinitionSchema, ['createdAt', 'updatedAt'])
const mapDefinitionSummary = createRowMapper(ApprovalDefinitionSummarySchema, [
  'createdAt',
  'updatedAt',
])
const mapVersion = createRowMapper(ApprovalVersionSchema, ['createdAt'])
const mapSummary = createRowMapper(ApprovalInstanceSummarySchema, ['createdAt', 'updatedAt'])
const mapEvent = createRowMapper(ApprovalEventSchema, ['createdAt'])

export const parseApprovalCursor = Effect.fnUntraced(function* (cursor?: string) {
  if (!cursor) {
    return undefined
  }
  const decoded = decodeCursor(cursor)
  if (!decoded || typeof decoded.sortByVal !== 'string') {
    return yield* appError('INVALID_CURSOR')
  }
  const { id, sortByVal } = decoded
  return yield* Effect.try({
    try: () => ({ id, createdAt: Temporal.Instant.from(sortByVal) }),
    catch: () => appError('INVALID_CURSOR'),
  })
})

export function approvalCursorFilter(
  createdAt: AnyPgColumn,
  id: AnyPgColumn,
  cursor: { createdAt: Temporal.Instant; id: string } | undefined,
) {
  return (
    cursor &&
    sql`(${createdAt}, ${id}) < (${cursor.createdAt.toString()}::timestamptz, ${cursor.id}::uuid)`
  )
}

export const buildApprovalPage = <T extends { id: string; createdAt: string }>(
  rows: readonly T[],
  limit: number,
) => buildCursorPage(rows, limit, ({ id, createdAt }) => ({ id, sortByVal: createdAt }))

export const catalog = Effect.fn('approvals.catalog')(function* () {
  const adapters = yield* ApprovalBusinessAdapters
  const organization = yield* ApprovalOrganization
  return {
    adapters: Object.keys(adapters)
      .sort()
      .map((businessType) => ({
        businessType,
        fields: [...adapters[businessType]!.fields],
      })),
    organizationLeader: organization.available === true,
  }
})

const { graph: _graph, ...definitionSummary } = getColumns(approvalDefinitions)
const { fields: _fields, ...instanceSummary } = getColumns(approvalInstances)

const isActiveDefinition = sql<boolean>`exists (
  select 1 from ${approvalActiveDefinitions}
  where ${approvalActiveDefinitions.definitionId} = ${approvalDefinitions.id}
)`

const definitionKeyword = (keyword: PageInput['keyword']) =>
  keywordFilter(keyword, [approvalDefinitions.key, approvalDefinitions.name])

export const listDefinitions = Effect.fn('approvals.listDefinitions')(function* (
  input: z.output<typeof ApprovalTableInputSchema>,
) {
  const db = yield* DbService
  const where = definitionKeyword(input.keyword)
  const entries = yield* db.use((d) =>
    d
      .select({
        definition: definitionSummary,
        isActive: isActiveDefinition,
        totalCount: windowTotalCountSql(),
      })
      .from(approvalDefinitions)
      .where(where)
      .orderBy(desc(approvalDefinitions.createdAt), desc(approvalDefinitions.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )
  const { rows, total } = yield* resolveWindowPage(
    entries.map(({ definition, isActive, totalCount }) => ({
      row: { ...definition, isActive },
      totalCount,
    })),
    input.page,
    () => db.use((d) => d.$count(approvalDefinitions, where)),
  )
  return buildOffsetPage({ ...input, items: rows.map(mapDefinitionSummary), total })
})

export const getDefinition = Effect.fn('approvals.getDefinition')(function* ({
  id,
}: {
  id: string
}) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ definition: approvalDefinitions, isActive: isActiveDefinition })
      .from(approvalDefinitions)
      .where(eq(approvalDefinitions.id, id)),
  )
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '审批流程定义' })
  }
  return mapDefinition({ ...row.definition, isActive: row.isActive })
})

export const listVersions = Effect.fn('approvals.listVersions')(function* (
  input: z.output<typeof ListApprovalVersionsSchema>,
) {
  const db = yield* DbService
  const cursor = yield* parseApprovalCursor(input.cursor)
  yield* getDefinition(input)
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(approvalVersions)
      .where(
        and(
          eq(approvalVersions.definitionId, input.id),
          approvalCursorFilter(approvalVersions.createdAt, approvalVersions.id, cursor),
        ),
      )
      .orderBy(desc(approvalVersions.createdAt), desc(approvalVersions.id))
      .limit(input.limit + 1),
  )
  return buildApprovalPage(rows.map(mapVersion), input.limit)
})

const currentReadActor = Effect.fnUntraced(function* () {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const tx = yield* CurrentTx
  const lookup = loadPrincipalFromDb(requestActor.id)
  const principal = tx ? yield* lookup : yield* db.withTransaction(lookup)
  if (!principal) {
    return yield* appError('UNAUTHORIZED')
  }
  if (principal.isDisabled) {
    return yield* appError('ACCOUNT_DISABLED')
  }
  if (principal.mustChangePassword) {
    return yield* appError('PASSWORD_CHANGE_REQUIRED')
  }
  return principal
})

const approvalAccess = Effect.fnUntraced(function* (lockedActor?: AuthenticatedUser) {
  const actor = lockedActor ?? (yield* currentReadActor())
  const authz = yield* AuthzService
  const registry = yield* ModuleRegistry
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    ['approval:read', 'approval:vote', 'approval:retry'],
  )
  return {
    userId: actor.id,
    isSuperAdmin: actor.isSuperAdmin,
    roleIds: actor.roles.map(({ id }) => id),
    canRead: allowed.includes('approval:read'),
    canVote: allowed.includes('approval:vote'),
    canRetry: allowed.includes('approval:retry'),
    organization: registry.approvalOrganization,
  }
})

type ApprovalAccess = Effect.Success<ReturnType<typeof approvalAccess>>

/** 审批行权限只来自本人发起、实际投票，或有效节点与指派。角色或组织关系撤销即时收回待办。 */
function assignedInstances(
  d: DrizzleDb,
  access: ApprovalAccess,
  now: Temporal.Instant,
  pendingOnly: boolean,
  instanceId?: string,
) {
  const stillLeader =
    access.organization?.matchesLeaderSql(approvalInstances.applicantId, access.userId) ??
    sql`false`
  const matchingRole =
    access.roleIds.length === 0
      ? sql`false`
      : sql`lower(step#>>'{config,role}') in (${sql.join(
          access.roleIds.map((id) => sql`${id}`),
          sql`, `,
        )})`
  const effective = sql`exists (
    select 1 from jsonb_array_elements(${approvalVersions.graph}->'steps') as step
    where step->>'id' = ${approvalNodes.stepId}
      and (
        step#>>'{config,assignment,kind}' = 'people'
        or (step#>>'{config,assignment,kind}' = 'role'
          and ${matchingRole})
        or (step#>>'{config,assignment,kind}' = 'organizationLeader' and ${stillLeader})
      )
  )`
  const actionable = sql`
    ${approvalNodes.deadlineAt} > ${now.toString()}::timestamptz
    and not exists (
      select 1 from ${approvalVotes}
      where ${approvalVotes.nodeId} = ${approvalNodes.id}
        and ${approvalVotes.userId} = ${access.userId}::uuid
    )
  `
  return d
    .select({ id: approvalInstances.id })
    .from(approvalAssignments)
    .innerJoin(approvalNodes, eq(approvalAssignments.nodeId, approvalNodes.id))
    .innerJoin(approvalInstances, eq(approvalInstances.id, approvalNodes.instanceId))
    .innerJoin(approvalVersions, eq(approvalVersions.id, approvalInstances.versionId))
    .where(
      and(
        access.canVote ? eq(approvalAssignments.userId, access.userId) : sql`false`,
        instanceId ? eq(approvalInstances.id, instanceId) : undefined,
        effective,
        pendingOnly
          ? and(
              eq(approvalInstances.status, 'pending'),
              eq(approvalInstances.currentNodeId, approvalNodes.id),
              eq(approvalNodes.status, 'active'),
              actionable,
            )
          : undefined,
      ),
    )
}

function handledInstances(d: DrizzleDb, userId: string, instanceId?: string) {
  return d
    .select({ id: approvalNodes.instanceId })
    .from(approvalVotes)
    .innerJoin(approvalNodes, eq(approvalNodes.id, approvalVotes.nodeId))
    .where(
      and(
        eq(approvalVotes.userId, userId),
        instanceId ? eq(approvalNodes.instanceId, instanceId) : undefined,
      ),
    )
}

// 先按用户取候选 ID。同一实例可命中多个身份和多个历史节点，合并后再计数、分页。
function visibleInstances(d: DrizzleDb, access: ApprovalAccess, now: Temporal.Instant) {
  return d
    .select({ id: approvalInstances.id })
    .from(approvalInstances)
    .where(eq(approvalInstances.applicantId, access.userId))
    .union(handledInstances(d, access.userId))
    .union(assignedInstances(d, access, now, false))
}

function visibleInstanceWhere(
  d: DrizzleDb,
  access: ApprovalAccess,
  now: Temporal.Instant,
  id: string,
) {
  return and(
    eq(approvalInstances.id, id),
    or(
      eq(approvalInstances.applicantId, access.userId),
      inArray(approvalInstances.id, handledInstances(d, access.userId, id)),
      inArray(approvalInstances.id, assignedInstances(d, access, now, false, id)),
    ),
  )
}

/** 与详情共用可见性条件。重试已锁定申请和操作者，无需再读节点、投票与时间线。 */
export const assertInstanceReadable = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  instance: { id: string; applicantId: string },
) {
  const access = yield* approvalAccess(actor)
  if (!access.canRead) {
    return yield* appError('FORBIDDEN', { action: 'approval:read' })
  }
  if (actor.id === instance.applicantId) {
    return
  }
  const db = yield* DbService
  const now = yield* currentInstant
  const [visible] = yield* db.use((d) =>
    d
      .select({ id: approvalInstances.id })
      .from(approvalInstances)
      .where(visibleInstanceWhere(d, access, now, instance.id)),
  )
  if (!visible) {
    return yield* appError('NOT_FOUND', { resource: '审批实例' })
  }
})

export const list = Effect.fn('approvals.list')(function* (
  input: z.output<typeof ListApprovalInstancesSchema>,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const access = yield* approvalAccess()
  if (!access.canRead) {
    return yield* appError('FORBIDDEN', { action: 'approval:read' })
  }
  const where = (d: DrizzleDb) =>
    and(
      input.view === 'pending'
        ? inArray(approvalInstances.id, assignedInstances(d, access, now, true))
        : input.view === 'started'
          ? eq(approvalInstances.applicantId, access.userId)
          : input.view === 'handled'
            ? inArray(approvalInstances.id, handledInstances(d, access.userId))
            : inArray(approvalInstances.id, visibleInstances(d, access, now)),
      input.status ? eq(approvalInstances.status, input.status) : undefined,
      keywordFilter(input.keyword, [
        approvalInstances.definitionName,
        approvalInstances.summary,
        approvalInstances.businessId,
      ]),
    )
  const entries = yield* db.use((d) =>
    d
      .select({ row: instanceSummary, totalCount: windowTotalCountSql() })
      .from(approvalInstances)
      .where(where(d))
      .orderBy(desc(approvalInstances.createdAt), desc(approvalInstances.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )
  const { rows, total } = yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(approvalInstances, where(d))),
  )
  return buildOffsetPage({ ...input, items: rows.map(mapSummary), total })
})

export const pendingCount = Effect.fn('approvals.pendingCount')(function* () {
  const access = yield* approvalAccess()
  if (!access.canRead || !access.canVote) {
    return 0
  }
  const now = yield* currentInstant
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ total: count() })
      // 每个实例只有一个当前节点，(node_id, user_id) 主键保证只计一次。
      .from(assignedInstances(d, access, now, true).as('pending')),
  )
  return row!.total
})

// 未约定截止时间的业务沿用节点超时。快照失效后，旧申请也不能继续处理。
export const snapshotDeadline = Effect.fnUntraced(function* (
  instance: typeof approvalInstances.$inferSelect,
) {
  const adapters = yield* ApprovalBusinessAdapters
  const adapter = Object.hasOwn(adapters, instance.businessType)
    ? adapters[instance.businessType]
    : undefined
  if (!adapter) {
    return null
  }
  if (adapter.snapshotDeadline) {
    return yield* adapter.snapshotDeadline({
      instanceId: instance.id,
      businessId: instance.businessId,
      businessVersion: instance.businessVersion,
    })
  }
  return undefined
})

export function snapshotExpired(
  deadline: Temporal.Instant | null | undefined,
  now: Temporal.Instant,
) {
  return (
    deadline === null || (deadline !== undefined && Temporal.Instant.compare(now, deadline) >= 0)
  )
}

export const detail = Effect.fn('approvals.detail')(
  function* ({
    id,
  }: {
    id: string
  }): Effect.fn.Return<
    ApprovalDetail,
    AppError,
    DbService | AuthzService | ModuleRegistry | CurrentActor
  > {
    const db = yield* DbService
    const access = yield* approvalAccess()
    if (!access.canRead) {
      return yield* appError('FORBIDDEN', { action: 'approval:read' })
    }
    const now = yield* currentInstant
    const [record] = yield* db.use((d) => {
      // 内层角色匹配使用自身的版本表，避免和外层详情 JOIN 同名产生歧义。
      return d
        .select({
          row: approvalInstances,
          graph: approvalVersions.graph,
          activeDefinitionId: approvalActiveDefinitions.definitionId,
          canVote: sql<boolean>`exists (${assignedInstances(d, access, now, true, id)})`.mapWith(
            Boolean,
          ),
        })
        .from(approvalInstances)
        .innerJoin(approvalVersions, eq(approvalInstances.versionId, approvalVersions.id))
        .leftJoin(
          approvalActiveDefinitions,
          eq(approvalActiveDefinitions.businessType, approvalInstances.businessType),
        )
        .where(visibleInstanceWhere(d, access, now, id))
        .for('share', { of: approvalInstances })
    })
    if (!record) {
      return yield* appError('NOT_FOUND', { resource: '审批实例' })
    }
    const { row } = record
    const nodes = yield* db.use((d) =>
      d
        .select()
        .from(approvalNodes)
        .where(eq(approvalNodes.instanceId, id))
        .orderBy(asc(approvalNodes.createdAt), asc(approvalNodes.id)),
    )
    const nodeIds = nodes.map((node) => node.id)
    const assignments = yield* db.use((d) =>
      d
        .select()
        .from(approvalAssignments)
        .where(inArray(approvalAssignments.nodeId, nodeIds))
        .orderBy(asc(approvalAssignments.userId)),
    )
    const votes = yield* db.use((d) =>
      d
        .select()
        .from(approvalVotes)
        .where(inArray(approvalVotes.nodeId, nodeIds))
        .orderBy(asc(approvalVotes.createdAt), asc(approvalVotes.userId)),
    )
    const events = yield* db.use((d) =>
      d
        .select()
        .from(approvalEvents)
        .where(eq(approvalEvents.instanceId, id))
        .orderBy(asc(approvalEvents.createdAt), asc(approvalEvents.id)),
    )
    const assignmentsByNode = Map.groupBy(assignments, (assignment) => assignment.nodeId)
    const votesByNode = Map.groupBy(votes, (vote) => vote.nodeId)
    const isApplicant = row.applicantId === access.userId
    const currentNode = nodes.find((node) => node.id === row.currentNodeId)
    const deadline =
      row.status === 'pending' || (isApplicant && row.status === 'withdrawn')
        ? yield* snapshotDeadline(row)
        : undefined
    const available = !snapshotExpired(deadline, now)
    const applicantCanAct =
      available &&
      isApplicant &&
      row.status === 'pending' &&
      currentNode?.status === 'active' &&
      Temporal.Instant.compare(now, currentNode.deadlineAt) < 0
    return {
      ...mapSummary(row),
      graph: record.graph,
      currentNodeId: row.currentNodeId,
      nodes: nodes.map((node): Node => ({
        id: node.id,
        stepId: node.stepId,
        title: node.title,
        quorum: node.quorum,
        status: node.status,
        deadlineAt: node.deadlineAt.toString(),
        createdAt: node.createdAt.toString(),
        assignees: (assignmentsByNode.get(node.id) ?? []).map(({ userId }) => userId),
        votes: (votesByNode.get(node.id) ?? []).map(({ userId, decision, reason, createdAt }) => ({
          userId,
          decision,
          reason,
          createdAt: createdAt.toString(),
        })),
      })),
      events: events.map(mapEvent),
      canVote: available && record.canVote,
      canWithdraw: applicantCanAct,
      canResubmit:
        available &&
        isApplicant &&
        row.status === 'withdrawn' &&
        Boolean(record.activeDefinitionId),
      canRemind:
        applicantCanAct &&
        (!currentNode.lastRemindedAt ||
          now.epochMilliseconds - currentNode.lastRemindedAt.epochMilliseconds >= 60_000),
      canRetry:
        (isApplicant || access.isSuperAdmin) && access.canRetry && row.executionStatus === 'failed',
    }
  },
  (operation) => Effect.flatMap(DbService, (db) => db.withTransaction(operation)),
)
