import {
  and,
  asc,
  desc,
  eq,
  getColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { userDepartmentId, userMemberships } from '#shared/data-scope/strategy'
import { appError } from '#shared/errors'
import { requireReturningRow } from '#shared/sql-filters'
import {
  enterpriseConnectors as connectors,
  enterpriseIdentities as identities,
  enterpriseSyncRuns as runs,
  outboxEvents,
  roles,
  twoFactors,
  users,
  userRoles,
} from '@verluma/db/schema'

import type { Grant } from './logic.ts'

export type Connector = typeof connectors.$inferSelect
type Connection = Pick<Connector, 'id' | 'tenantId'>
const matchConnector = ({ id, tenantId }: Connection) =>
  and(eq(connectors.id, id), eq(connectors.tenantId, tenantId))
export const insertConnector = Effect.fnUntraced(function* (row: typeof connectors.$inferInsert) {
  const db = yield* DbService
  yield* db.use((d) => d.insert(connectors).values(row))
})
export const findConnector = Effect.fnUntraced(function* (connection: Connection, lock = false) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => {
    const query = d.select().from(connectors).where(matchConnector(connection))
    return lock ? query.for('update') : query
  })
  return row
})
export const insertEvent = Effect.fnUntraced(function* (
  taskName: string,
  subjectId: string,
  input: { platform: Connector['platform']; trigger: 'callback' | 'stream'; hash: string },
) {
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .insert(outboxEvents)
      .values({ taskName, subjectId, dedupeKey: input.hash, input })
      .onConflictDoNothing({
        target: [outboxEvents.taskName, outboxEvents.dedupeKey],
        where: and(isNull(outboxEvents.deliveredAt), isNotNull(outboxEvents.dedupeKey)),
      }),
  )
})
export const appliedEvent = Effect.fnUntraced(function* (
  { id, tenantId }: Connection,
  eventHashes: string[],
) {
  const db = yield* DbService
  // 同一轮领取可能混有重投和新事件。仅当所有摘要都已处理才允许跳过完整核对。
  const pending = yield* db.executeRows(sql`
    select 1 from jsonb_array_elements_text(${JSON.stringify(eventHashes)}::jsonb) e(hash)
    where not exists (
      select 1 from ${runs}
      where ${runs.tenantId} = ${tenantId} and ${runs.connectorId} = ${id}
      and (${runs.state} = 'applied' or (
        ${runs.state} = 'blocked' and ${runs.report}->>'hold' = 'true'
        and ${runs.report}->>'processed' = ${runs.report}->>'total' and ${runs.report}->>'reason' is null
      ))
      and ${runs.report}->'eventHashes' ? e.hash
    )
    limit 1
  `)
  return pending.length === 0
})
export const reserveSync = Effect.fnUntraced(function* (connection: Connection) {
  const db = yield* DbService
  const [connector] = yield* db.use((d) =>
    d
      .update(connectors)
      .set({ version: sql`${connectors.version}+1` })
      .where(matchConnector(connection))
      .returning(),
  )
  return connector
})
// 调用方已经通过 reserveSync 取得该连接器的写锁并推进版本。
export const replaceCredentials = Effect.fnUntraced(function* (
  connector: Connector,
  credentials: string,
) {
  const db = yield* DbService
  yield* db.use((d) => d.update(connectors).set({ credentials }).where(matchConnector(connector)))
})
export const lockVersion = Effect.fnUntraced(function* (connector: Connector) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ version: connectors.version })
      .from(connectors)
      .where(matchConnector(connector))
      .for('update'),
  )
  return row?.version === connector.version
})
export const findBindings = Effect.fnUntraced(function* (
  { id, tenantId }: Connection,
  filter?: { subjects: string[]; userIds: string[] },
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(identities)
      .where(
        and(
          eq(identities.tenantId, tenantId),
          eq(identities.connectorId, id),
          filter
            ? or(
                inArray(identities.subjectId, filter.subjects),
                inArray(identities.userId, filter.userIds),
              )
            : undefined,
        ),
      )
      .orderBy(asc(identities.subjectId)),
  )
})
// 定时、手动核对和事件重投都不能替换人工确认人或消耗预览。
const confirmed = and(eq(runs.state, 'applied'), sql`${runs.report}->>'trigger' = 'apply'`)
// 已生效配置和之后尚未完成的人工确认均保护部门。预览、旧映射以及自动轮询不能占用部门。
export const assertUnmappedDepartment = Effect.fnUntraced(function* (
  tenantId: string,
  departmentId: string,
) {
  const db = yield* DbService
  const referenced = yield* db.executeRows(sql`
    with applied as (
      select distinct on (${runs.connectorId}) ${runs.connectorId} as connector, ${runs.version} as revision
      from ${runs} where ${runs.tenantId} = ${tenantId} and ${confirmed}
      order by ${runs.connectorId}, ${runs.version} desc
    )
    select 1 from ${runs} left join applied on ${runs.connectorId} = applied.connector
    where ${runs.tenantId} = ${tenantId} and ${runs.report}->>'trigger' = 'apply'
      and (${runs.version} = applied.revision or (
        ${runs.version} > coalesce(applied.revision, 0) and (
          ${runs.state} = 'running' or (${runs.state} = 'blocked' and (${runs.report}->>'processed')::int > 0)
        )
      ))
      and ${runs.report}->'mapping'->'departments' @> ${JSON.stringify([{ departmentId }])}::jsonb
    limit 1
  `)
  if (referenced.length) {
    return yield* appError('DEPENDENCY_IN_USE', {
      resource: '组织部门',
      dependent: '企业通讯录映射，请先调整并确认映射',
    })
  }
})
// 登录、事件和续跑检查只需配置与摘要，避免为每次核对加载整份人员结果。
const runSource = {
  version: runs.version,
  actorId: runs.actorId,
  state: runs.state,
  report: sql<unknown>`jsonb_build_object('mapping', ${runs.report}->'mapping', 'snapshotHash', ${runs.report}->'snapshotHash', 'proof', ${runs.report}->'proof')`,
}
// 预览或轮换可能让原批次无法继续，但不能让部分提交的撤权失效。
export const pendingApplication = Effect.fnUntraced(function* (
  { id, tenantId }: Connection,
  sinceVersion: bigint,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select(runSource)
      .from(runs)
      .where(
        and(
          eq(runs.tenantId, tenantId),
          eq(runs.connectorId, id),
          gt(runs.version, sinceVersion),
          sql`${runs.report}->>'trigger' = 'apply'`,
          or(
            eq(runs.state, 'running'),
            and(eq(runs.state, 'blocked'), sql`(${runs.report}->>'processed')::int > 0`),
          ),
        ),
      )
      .orderBy(desc(runs.version))
      .limit(1),
  )
  return row
})
// 来源曾管理的任职或授权也属于核对范围，避免调出成员遗漏撤权。
export const previousDepartmentSubjects = Effect.fnUntraced(function* (
  connector: Connector,
  departmentId: string,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({ subjectId: identities.subjectId })
      .from(identities)
      .where(
        and(
          eq(identities.tenantId, connector.tenantId),
          eq(identities.connectorId, connector.id),
          or(
            sql`${departmentId} = any(${identities.departmentIds})`,
            sql`exists (
      select 1 from ${userRoles}
      where ${userRoles.userId} = ${identities.userId} and ${userRoles.departmentId} = ${departmentId}
        and ${userRoles.source} = ${connector.platform} and starts_with(${userRoles.sourceId}, ${connector.id + '/'})
    )`,
          ),
        ),
      ),
  )
})
export const previousRun = Effect.fnUntraced(function* (
  { id, tenantId }: Connection,
  confirmedOnly: boolean,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select(runSource)
      .from(runs)
      .where(
        and(
          eq(runs.tenantId, tenantId),
          eq(runs.connectorId, id),
          confirmedOnly ? confirmed : sql`${runs.report}->>'trigger' in ('preview', 'apply')`,
        ),
      )
      .orderBy(desc(runs.version))
      .limit(1),
  )
  return row
})
export const recordRun = Effect.fnUntraced(function* (
  connector: Connector,
  actorId: string,
  state: typeof runs.$inferInsert.state,
  report: object,
) {
  const db = yield* DbService
  yield* db.use((d) =>
    d.insert(runs).values({
      tenantId: connector.tenantId,
      connectorId: connector.id,
      version: connector.version,
      actorId,
      state,
      report,
    }),
  )
})
export const syncHistory = Effect.fnUntraced(function* (
  { id, tenantId }: Connection,
  before?: string,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        actorId: runs.actorId,
        version: runs.version,
        createdAt: runs.createdAt,
        state: runs.state,
        report: runs.report,
        currentVersion: connectors.version,
      })
      .from(runs)
      .innerJoin(
        connectors,
        and(eq(connectors.id, runs.connectorId), eq(connectors.tenantId, tenantId)),
      )
      .where(
        and(
          eq(runs.connectorId, id),
          eq(runs.tenantId, tenantId),
          before ? lt(runs.version, BigInt(before)) : undefined,
        ),
      )
      .orderBy(desc(runs.version))
      .limit(11),
  )
})
export const interruptedRun = Effect.fnUntraced(function* (connector: Connector, actorId: string) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ report: runs.report })
      .from(runs)
      .where(
        and(
          eq(runs.connectorId, connector.id),
          eq(runs.tenantId, connector.tenantId),
          eq(runs.version, connector.version),
          eq(runs.state, 'running'),
          eq(runs.actorId, actorId),
        ),
      ),
  )
  return row
})
// 进度和本批成员变更同事务提交。即使租约意外重叠，旧进度也不能重复落库。
export const advanceRun = Effect.fnUntraced(function* (
  connector: Connector,
  offset: number,
  processed: number,
  state: 'running' | 'applied' | 'blocked',
  reason?: string,
  summary: readonly object[] = [],
  full = false,
) {
  const db = yield* DbService
  const base =
    state === 'running'
      ? sql`${runs.report}`
      : sql`${runs.report} #- '{mapping,reactivate}' #- '{mapping,releaseHold}'`
  const [row] = yield* db.use((d) =>
    d
      .update(runs)
      .set({
        state,
        report: sql`jsonb_set(${base}, '{summary}', (${runs.report}->'summary') || ${JSON.stringify(summary)}::jsonb) || ${JSON.stringify({ processed, reason })}::jsonb`,
      })
      .where(
        and(
          eq(runs.connectorId, connector.id),
          eq(runs.tenantId, connector.tenantId),
          eq(runs.version, connector.version),
          eq(runs.state, 'running'),
          sql`${runs.report}->>'processed' = ${String(offset)}`,
        ),
      )
      .returning({ id: runs.id }),
  )
  if (row && state === 'applied' && full) {
    const now = yield* currentInstant
    yield* db.use((d) =>
      d.update(connectors).set({ lastSuccessAt: now }).where(matchConnector(connector)),
    )
  }
  return !!row
})
export const lockMappingRoles = Effect.fnUntraced(function* (ids: string[]) {
  if (!ids.length) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        id: roles.id,
        name: roles.name,
        code: roles.code,
        dataScope: roles.dataScope,
        permissions: roles.permissions,
        scopeOverrides: roles.scopeOverrides,
      })
      .from(roles)
      .where(and(inArray(roles.id, ids), eq(roles.status, 'active'), isNull(roles.deletedAt)))
      .orderBy(asc(roles.id))
      .for('share'),
  )
})
export const lockAccounts = Effect.fnUntraced(function* (ids: string[], includeDeleted = false) {
  if (!ids.length) {
    return []
  }
  const db = yield* DbService
  const accounts = yield* db.use((d) =>
    d
      .select({
        id: users.id,
        status: users.status,
        sessionEpoch: users.sessionEpoch,
        isSuperAdmin: users.isSuperAdmin,
        enterpriseManaged: users.enterpriseManaged,
        deletedAt: users.deletedAt,
      })
      .from(users)
      .where(and(inArray(users.id, ids), includeDeleted ? undefined : isNull(users.deletedAt)))
      .orderBy(asc(users.id))
      .for('no key update'),
  )
  // 等待行锁后再读关联，避免将等待前的快照写回。
  const memberships = yield* db.use((d) =>
    d
      .select({ id: users.id, userDepartmentId, userMemberships })
      .from(users)
      .where(inArray(users.id, ids)),
  )
  const grants = yield* db.use((d) =>
    d
      .select({
        ...getColumns(userRoles),
        roleCode: roles.code,
        roleName: roles.name,
        roleStatus: roles.status,
        roleDeletedAt: roles.deletedAt,
      })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(inArray(userRoles.userId, ids))
      .orderBy(asc(userRoles.id)),
  )
  const byUser = Map.groupBy(grants, (grant) => grant.userId)
  const records = new Map(memberships.map((m) => [m.id, m]))
  return accounts.map((account) => ({
    ...account,
    membership: records.get(account.id),
    grants: byUser.get(account.id) ?? [],
  }))
})
export const createManagedAccount = Effect.fnUntraced(function* (username: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .insert(users)
      .values({ username, name: username, enterpriseManaged: true })
      .returning({ id: users.id }),
  )
  return (yield* requireReturningRow(rows, '企业托管账号')).id
})
export const reactivateManagedAccount = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .update(users)
      .set({ status: 'active' })
      .where(
        and(
          eq(users.id, userId),
          eq(users.enterpriseManaged, true),
          eq(users.isSuperAdmin, false),
          isNull(users.deletedAt),
          eq(users.status, 'disabled'),
        ),
      )
      .returning({ id: users.id }),
  )
  yield* requireReturningRow(rows, '复职托管账号')
})
export const disableManagedAccount = Effect.fnUntraced(function* (userId: string) {
  const db = yield* DbService
  yield* db.use((d) =>
    d
      .update(users)
      .set({ status: 'disabled' })
      .where(
        and(eq(users.id, userId), eq(users.enterpriseManaged, true), eq(users.isSuperAdmin, false)),
      ),
  )
})
export const bindingAccounts = Effect.fnUntraced(function* ({ id, tenantId }: Connection) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        subjectId: identities.subjectId,
        userId: identities.userId,
        canUnlink: sql<boolean>`(${users.deletedAt} is not null or not ${users.enterpriseManaged}) and not ${users.isSuperAdmin}`,
      })
      .from(identities)
      .innerJoin(users, eq(users.id, identities.userId))
      .where(and(eq(identities.tenantId, tenantId), eq(identities.connectorId, id))),
  )
})
export const deleteBinding = Effect.fnUntraced(function* (
  { id, tenantId }: Connection,
  subjectId: string,
  userId: string,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .delete(identities)
      .where(
        and(
          eq(identities.tenantId, tenantId),
          eq(identities.connectorId, id),
          eq(identities.userId, userId),
          eq(identities.subjectId, subjectId),
        ),
      )
      .returning({ id: identities.id }),
  )
  yield* requireReturningRow(rows, '企业身份关联')
})
export const saveBinding = Effect.fnUntraced(function* (
  connector: Connector,
  subjectId: string,
  userId: string,
  status: typeof identities.$inferInsert.status,
  departmentIds: string[],
) {
  const db = yield* DbService
  const data = { status, departmentIds, verifiedAt: yield* currentInstant }
  yield* db.use((d) =>
    d
      .insert(identities)
      .values({
        tenantId: connector.tenantId,
        connectorId: connector.id,
        subjectType: connector.platform === 'feishu' ? 'open_id' : 'userid',
        subjectId,
        userId,
        ...data,
      })
      .onConflictDoUpdate({
        target: [
          identities.tenantId,
          identities.connectorId,
          identities.subjectType,
          identities.subjectId,
        ],
        set: data,
      }),
  )
})
export const reconcileGrants = Effect.fnUntraced(function* (
  userId: string,
  source: string,
  remove: string[],
  grants: Grant[],
  expiresAt: Temporal.Instant,
) {
  const db = yield* DbService
  if (remove.length) {
    yield* db.use((d) =>
      d
        .delete(userRoles)
        .where(
          and(
            eq(userRoles.userId, userId),
            eq(userRoles.source, source),
            inArray(userRoles.id, remove),
          ),
        ),
    )
  }
  if (grants.length) {
    yield* db.use((d) =>
      d
        .insert(userRoles)
        .values(grants.map((g) => ({ ...g, userId, source, expiresAt })))
        .onConflictDoUpdate({
          target: [
            userRoles.userId,
            userRoles.roleId,
            userRoles.departmentId,
            userRoles.source,
            userRoles.sourceId,
          ],
          set: { expiresAt },
        }),
    )
  }
})

/** 只读取当前租户的可展示字段。核对失败时仍保留最后生效的映射。 */
export const listConnectors = Effect.fnUntraced(function* (tenantId: string) {
  const db = yield* DbService
  return yield* db.use((d) => {
    const match = and(eq(runs.tenantId, tenantId), eq(runs.connectorId, connectors.id))
    const latest = d
      .select({
        state: runs.state,
        reason: sql<string | null>`${runs.report}->>'reason'`.as('reason'),
        hold: sql<string | null>`${runs.report}->>'hold'`.as('hold'),
      })
      .from(runs)
      .where(match)
      .orderBy(desc(runs.version))
      .limit(1)
      .as('latest')
    const applied = d
      .select({
        mapping: sql<unknown>`${runs.report}->'mapping'`.as('mapping'),
      })
      .from(runs)
      .where(and(match, confirmed))
      .orderBy(desc(runs.version))
      .limit(1)
      .as('applied')
    return d
      .select({
        id: connectors.id,
        platform: connectors.platform,
        enterpriseId: connectors.enterpriseId,
        appId: connectors.appId,
        lastSuccessAt: connectors.lastSuccessAt,
        lastState: latest.state,
        reason: latest.reason,
        hold: latest.hold,
        mapping: applied.mapping,
      })
      .from(connectors)
      .leftJoinLateral(latest, sql`true`)
      .leftJoinLateral(applied, sql`true`)
      .where(eq(connectors.tenantId, tenantId))
      .orderBy(asc(connectors.platform), asc(connectors.enterpriseId), asc(connectors.appId))
  })
})

/** 用户行锁与代次校验令一批旧申请最多成功一次。旧验证码与备用码同时作废。 */
export const replaceManagedFactor = Effect.fnUntraced(function* (
  userId: string,
  epoch: number,
  secret: string,
  backupCodes: string,
) {
  const db = yield* DbService
  const [account] = yield* db.use((d) =>
    d
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, userId),
          eq(users.sessionEpoch, epoch),
          eq(users.status, 'active'),
          isNull(users.deletedAt),
          eq(users.isSuperAdmin, false),
          eq(users.enterpriseManaged, true),
          eq(users.twoFactorEnabled, true),
        ),
      )
      .for('update'),
  )
  if (!account) {
    return false
  }
  const [updated] = yield* db.use((d) =>
    d
      .update(twoFactors)
      .set({ secret, backupCodes, failedVerificationCount: 0, lockedUntil: null })
      .where(and(eq(twoFactors.userId, userId), eq(twoFactors.verified, true)))
      .returning({ id: twoFactors.id }),
  )
  return !!updated
})
