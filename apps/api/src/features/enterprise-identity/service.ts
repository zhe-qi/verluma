import { createHash, randomUUID } from 'node:crypto'

import { Effect, Option } from 'effect'
import { z } from 'zod'

import { AuditService, createAuditDrainBatch, withAuditActor } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { assertOutsideTransaction, DbService } from '#infra/db.layer'
import { loadEnterpriseConfig } from '#infra/enterprise-identity/config'
import {
  openCredentials,
  sealCredentials,
  type CredentialKeyring,
  type EnterpriseCredentials,
} from '#infra/enterprise-identity/credentials'
import type { DirectoryApplication as Application } from '#infra/enterprise-identity/directory'
import { enterpriseLoginRevision } from '#infra/enterprise-identity/login'
import { readReplacement } from '#infra/enterprise-identity/recovery'
import { EnvService } from '#infra/env'
import { InboxService } from '#infra/inbox.layer'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { lockReferencedDepartments, setUserDepartments } from '#shared/data-scope/strategy'
import { AppError, appError } from '#shared/errors'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { guardStepUp } from '#shared/step-up'
import { CurrentTenant, tenantScopedKey, withCurrentTenant } from '#shared/tenant'
import {
  EnterpriseMappingSchema,
  EnterpriseSyncResultSchema,
  MAX_ROLES_PER_USER,
  type EnterpriseHistory,
  type EnterpriseInspection,
} from '@verluma/contract'
import { isDepartmentRoleAllowed } from '@verluma/contract/permissions'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import { createMemberMapper, grantKey, type Mapping } from './logic.ts'
import {
  type DirectoryInput,
  readEnterpriseDirectory,
  type DirectorySnapshot,
} from './provisioning.ts'
import { enterpriseLoginEligibility } from './queries.ts'
import {
  advanceRun,
  interruptedRun,
  syncHistory,
  appliedEvent,
  findConnector,
  createManagedAccount,
  disableManagedAccount,
  deleteBinding,
  bindingAccounts,
  findBindings,
  insertConnector,
  listConnectors,
  lockAccounts,
  lockMappingRoles,
  lockVersion,
  pendingApplication,
  previousRun,
  previousDepartmentSubjects,
  reactivateManagedAccount,
  reconcileGrants,
  recordRun,
  replaceCredentials,
  replaceManagedFactor,
  reserveSync,
  saveBinding,
  type Connector,
} from './repo.ts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const invalid = (why: string) => appError('VALIDATION_ERROR', undefined, { why })
const authorize = Effect.gen(function* () {
  const actor = yield* CurrentActor
  const fresh = yield* lockApprovalBusinessActor(actor.id, 'user:write')
  if (!fresh.isSuperAdmin || fresh.enterpriseManaged) {
    return yield* appError('FORBIDDEN', { action: 'user:write' })
  }
  return fresh
})

export const connectEnterprise = Effect.fn('enterprise.connect')(function* (
  app: Application,
  keyring: CredentialKeyring,
  secrets: EnterpriseCredentials,
) {
  const { tenantId } = yield* CurrentTenant
  const context = { ...app, id: randomUUID(), tenantId }
  if (!app.enterpriseId.trim() || !app.appId.trim()) {
    return yield* invalid('缺少企业或应用标识')
  }
  const credentials = yield* Effect.try({
    try: () => sealCredentials(context, keyring, secrets),
    catch: () => invalid('企业凭证不可用'),
  })
  const audit = yield* AuditService
  yield* withCurrentTenant(
    Effect.gen(function* () {
      const actor = yield* authorize
      yield* insertConnector({ ...context, credentials })
      yield* audit
        .record('enterprise_connector', {
          action: 'enterprise:connect',
          resourceId: context.id,
          afterSnapshot: {
            platform: app.platform,
            enterpriseId: app.enterpriseId,
            appId: app.appId,
          },
        })
        .pipe(withAuditActor(actor))
    }),
  )
  return context.id
})

interface EventBatch {
  trigger: 'stream' | 'callback'
  eventHashes: string[]
  platform: Application['platform']
}

type Command =
  | { mode: 'preview'; mapping: Mapping }
  | { mode: 'apply'; mapping: Mapping; proof: string }
  | { mode: 'resume'; version: string }
  | {
      mode: 'reconcile'
      trigger?: 'timer' | 'manual'
      subjectId?: string
      externalDepartmentId?: string
    }
  | ({ mode: 'reconcile' } & EventBatch)
/** 仅由受信任的适配器换取短期访问令牌。测试用回环地址替代平台。 */
export type DirectoryReader = (
  app: Application,
  credentials: EnterpriseCredentials,
  query: Omit<DirectoryInput, 'accessToken'>,
  signal: AbortSignal,
) => Promise<DirectorySnapshot>
const savedMapping = z.object({
  mapping: EnterpriseMappingSchema,
  snapshotHash: z.string().nullish(),
})
const preview = z.object({ proof: z.string() })

const planSync = Effect.fnUntraced(function* (
  connector: Connector,
  mapping: Mapping,
  snapshot: DirectorySnapshot,
  ttl: number,
  reconcile: boolean,
) {
  const members = snapshot.members
  const subjects = new Set(members.map((m) => m.subjectId))
  const links = new Map(
    mapping.links.filter((link) => subjects.has(link.subjectId)).map((l) => [l.subjectId, l]),
  )
  const userIds = [...links.values()].map((l) => l.userId)
  const bindings = yield* findBindings(connector, { subjects: [...subjects], userIds })
  const accounts = yield* lockAccounts(
    [...new Set([...bindings.map((b) => b.userId), ...userIds])],
    true,
  )
  const roles = yield* lockMappingRoles([...new Set(mapping.rules.map((r) => r.roleId))])
  const departments = yield* lockReferencedDepartments(
    mapping.departments.map((d) => d.departmentId),
    true,
  )
  const invalidTargets = departments.length !== mapping.departments.length
  if (invalidTargets && !reconcile) {
    return yield* invalid('请检查部门模块和映射目标是否启用')
  }
  const approved = new Map(roles.filter(isDepartmentRoleAllowed).map((r) => [r.id, r.name]))
  const names = new Map(departments.map((d) => [d.id, d.name]))
  const bySubject = new Map(bindings.map((b) => [b.subjectId, b]))
  const byUser = new Map(bindings.map((b) => [b.userId, b.subjectId]))
  const byAccount = new Map(accounts.map((a) => [a.id, a]))
  const excluded = new Set(mapping.excluded)
  if (
    !reconcile &&
    bindings.some((binding) => {
      const account = byAccount.get(binding.userId)
      return (
        excluded.has(binding.subjectId) &&
        (!account || (!account.deletedAt && account.enterpriseManaged) || account.isSuperAdmin)
      )
    })
  ) {
    return yield* invalid('仅可解绑已删除账号或普通本地账号')
  }
  const mapMember = createMemberMapper(connector.id, mapping)
  const changes = members.map((member) => {
    const { subjectId } = member
    const binding = bySubject.get(subjectId)
    const link = links.get(subjectId)
    const userId = binding?.userId ?? link?.userId
    const account = userId ? byAccount.get(userId) : undefined
    const boundUserId = binding?.userId
    const canUnlink =
      !!binding &&
      !!account &&
      (!!account.deletedAt || !account.enterpriseManaged) &&
      !account.isSuperAdmin
    // 旧映射异常时，绝不以该映射发放、续期或推断人员变更。只处理来源明确证实的已绑定离职。
    if (invalidTargets && (!binding || member.status !== 'left')) {
      return { subjectId, boundUserId, canUnlink, conflict: '部门映射失效，暂停核对' }
    }
    // 解绑只在管理员确认的这一次执行。保留排除标记，避免自动建号，旧记录也不能绕过离职撤权。
    const unlinking = !reconcile && excluded.has(subjectId) && canUnlink
    if (excluded.has(subjectId) && !unlinking && (!binding || member.status !== 'left')) {
      return { subjectId, boundUserId, canUnlink, conflict: '已排除自动关联和建号' }
    }
    const mapped = mapMember(unlinking ? { ...member, status: 'out_of_scope' } : member)
    const withdrawing = !!binding && (mapped.status === 'left' || mapped.status === 'out_of_scope')
    // 人工停用和离职使用不同的一次性指令，必须在重新证实本人在职与主部门后明确确认。
    const eligible =
      !!binding &&
      mapped.status === 'active' &&
      account?.status === 'disabled' &&
      !account.deletedAt &&
      account.enterpriseManaged &&
      !account.isSuperAdmin &&
      (!link || link.userId === binding.userId)
    const canReactivate = eligible && binding.status === 'left'
    const canReleaseHold = eligible && binding.status !== 'left'
    const releasing = canReleaseHold && mapping.releaseHold?.includes(subjectId) === true
    const reactivating =
      releasing || (canReactivate && mapping.reactivate?.includes(subjectId) === true)
    const conflict = account?.isSuperAdmin
      ? '保护超级管理员'
      : userId &&
          (!account ||
            (account.deletedAt && !unlinking) ||
            (account.status !== 'active' && !reactivating && !withdrawing))
        ? '账号不存在或已停用'
        : !withdrawing &&
            link &&
            ((!binding && account?.enterpriseManaged) ||
              link.userId !== userId ||
              (byUser.has(link.userId) && byUser.get(link.userId) !== subjectId))
          ? '关联冲突'
          : !binding && mapped.status !== 'active'
            ? '主部门待核对或成员已离开'
            : !userId && !mapping.allowCreate
              ? '等待人工关联'
              : null
    if (conflict) {
      return { subjectId, conflict, boundUserId, canUnlink, canReactivate, canReleaseHold }
    }
    const owned = binding?.departmentIds ?? []
    const current = account?.membership?.userMemberships.map((m) => m.id) ?? []
    const primary = account?.membership?.userDepartmentId
    const local = current.filter((id) => !owned.includes(id))
    const managed = account?.enterpriseManaged ?? true
    // 本地已停用的托管账号不能因一次离职通知而获得复职资格。已由来源停用的保留离职证据。
    const status =
      managed && account?.status === 'disabled' && withdrawing
        ? binding.status === 'left'
          ? ('left' as const)
          : ('pending' as const)
        : mapped.status
    // 关联本地账号只在已有任职中授予权限，不接管本地任职及默认写入归属。
    const desired =
      managed && mapped.status === 'active'
        ? mapped.departmentIds.filter((id) => !local.includes(id))
        : []
    const departmentIds = [...local, ...desired].sort()
    const primaryId =
      primary && local.includes(primary)
        ? primary
        : managed && mapped.status === 'active'
          ? mapped.primaryId
          : null
    const mine =
      account?.grants.filter(
        (g) => g.source === connector.platform && g.sourceId.startsWith(connector.id + '/'),
      ) ?? []
    const other = account?.grants.filter((g) => !g.roleDeletedAt && !mine.includes(g)) ?? []
    const grants = mapped.grants.filter(
      (g) => approved.has(g.roleId) && departmentIds.includes(g.departmentId),
    )
    const unresolved = [
      ...mapped.unresolved,
      ...mapped.grants.filter((g) => !grants.includes(g)).map((g) => g.sourceId),
    ]
    const nextKeys = new Set(grants.map(grantKey))
    const currentKeys = new Set(mine.map(grantKey))
    // 摘要和审计保留授权身份、归属和角色状态，轮询续期时间不属于管理员确认的差异。
    const remove = mine
      .filter((g) => !nextKeys.has(grantKey(g)))
      .map(
        ({
          id,
          source,
          sourceId,
          departmentId,
          roleId,
          roleCode,
          roleName,
          roleStatus,
          roleDeletedAt,
        }) => ({
          id,
          source,
          sourceId,
          departmentId,
          roleId,
          roleCode,
          roleName,
          roleStatus,
          roleDeletedAt,
        }),
      )
    const add = grants.filter((g) => !currentKeys.has(grantKey(g)))
    const limit = new Set([...grants, ...other].map((g) => g.roleId)).size > MAX_ROLES_PER_USER
    const dormant = other.some(
      (g) =>
        g.departmentId &&
        departmentIds.includes(g.departmentId) &&
        !current.includes(g.departmentId),
    )
    // 账号停用时所有独立来源都处于不可用状态，包括无部门约束的手动授权。
    const restored = reactivating
      ? other.filter((g) => !g.departmentId || departmentIds.includes(g.departmentId))
      : []
    if (reactivating && (restored.length || limit || !primaryId)) {
      return {
        subjectId,
        userId,
        manualReview: restored
          .filter((g) => g.source === 'manual' && g.sourceId === 'manual')
          .map(({ roleId, roleCode, departmentId }) => ({ roleId, roleCode, departmentId })),
        conflict: restored.length
          ? '复职将恢复其他来源的失效权限，请先复核旧授权'
          : '复职条件不满足，请复核角色数量和主部门',
      }
    }
    return {
      subjectId,
      conflict: null,
      bindingId: binding?.id,
      epoch: account?.sessionEpoch,
      boundUserId,
      canUnlink,
      unlinking,
      releasing,
      userId,
      managed,
      owned,
      memberships: account?.membership?.userMemberships ?? [],
      reactivating,
      desired,
      departmentIds,
      primaryId,
      current,
      primary,
      previous: binding?.status,
      status,
      grants,
      remove,
      add,
      unresolved,
      blocked: !unlinking && (limit || dormant || (!primaryId && departmentIds.length > 0)),
      expands:
        reactivating || !binding || add.length > 0 || desired.some((id) => !current.includes(id)),
    }
  })
  return {
    changes,
    approved,
    names,
    invalidTargets,
    proof: digest([connector.id, ttl, mapping, roles, invalidTargets, changes]),
  }
})

type Plan = Effect.Success<ReturnType<typeof planSync>>
const writeChanges = Effect.fnUntraced(function* (
  connector: Connector,
  actor: Effect.Success<typeof authorize>,
  changes: Plan['changes'],
  trigger: string,
  ttl: number,
  hold: boolean,
  withdrawalsOnly = false,
) {
  const { platform, id } = connector
  const now = yield* currentInstant
  const db = yield* DbService
  const audit = yield* AuditService
  const authz = yield* AuthzService
  const sessions = yield* SessionStoreService
  const sse = Option.getOrUndefined(yield* Effect.serviceOption(SseHubService))
  const disconnect = new Set<string>()
  const invalidate = new Set<string>()
  const batch = createAuditDrainBatch()
  for (const change of changes) {
    if (change.conflict !== null) {
      continue
    }
    const paused =
      change.blocked || (hold && change.expands) || (withdrawalsOnly && change.status === 'active')
    if (paused && !change.userId) {
      continue
    }
    const userId =
      change.userId ??
      (yield* createManagedAccount('ent_' + digest([id, change.subjectId]).slice(0, 24)))
    const grants = withdrawalsOnly
      ? []
      : paused
        ? change.grants.filter((g) => !change.add.includes(g))
        : change.grants
    yield* reconcileGrants(
      userId,
      platform,
      change.remove.map((g) => g.id),
      grants,
      now.add({ seconds: ttl }),
    )
    if (change.unlinking) {
      yield* deleteBinding(connector, change.subjectId, userId)
    } else if (!paused) {
      if (change.reactivating) {
        yield* reactivateManagedAccount(userId)
      }
      if (change.managed) {
        yield* setUserDepartments(userId, change.primaryId, change.departmentIds)
      }
      yield* saveBinding(connector, change.subjectId, userId, change.status, change.desired)
    } else if (change.status !== 'active' && change.previous) {
      // 即使保留主部门等人工核对，也必须同步已确认的离职，保留来源拥有的任职供复职时比对。
      yield* saveBinding(connector, change.subjectId, userId, change.status, change.owned)
    }
    if (!change.unlinking && change.status === 'left' && change.managed) {
      yield* disableManagedAccount(userId)
    }
    if (
      change.unlinking ||
      change.reactivating ||
      (change.status !== 'active' && change.previous === 'active')
    ) {
      yield* sessions.revokeUserSessions(userId)
      disconnect.add(userId)
    }
    invalidate.add(userId)
    if (
      change.unlinking ||
      change.reactivating ||
      change.remove.length ||
      change.add.length ||
      change.previous !== change.status ||
      change.primary !== change.primaryId ||
      change.current.toSorted().join() !== change.departmentIds.join()
    ) {
      yield* audit
        .record(
          'user',
          {
            action: 'user:assign-roles',
            resourceId: userId,
            beforeSnapshot: {
              departmentIds: change.current,
              removed: change.remove.map((g) => g.sourceId),
            },
            afterSnapshot: {
              connectorId: id,
              trigger,
              platform,
              version: String(connector.version),
              status: change.status,
              ...(change.unlinking && { unlinked: true, subjectId: change.subjectId }),
              ...(change.reactivating && {
                reactivated: true,
                releasedManualHold: change.releasing,
              }),
              paused,
              grants,
              departmentIds: paused ? change.current : change.departmentIds,
            },
          },
          batch,
        )
        .pipe(withAuditActor(actor))
    }
  }
  // 按原顺序先断开已撤权的连接，再刷新主体缓存，最后一次性投递本批审计。
  if (sse && disconnect.size) {
    yield* db.onAfterCommit(Array.from(disconnect, (userId) => sse.disconnectUser(userId)))
  }
  if (invalidate.size) {
    yield* db.onAfterCommit(
      Array.from(invalidate, (userId) => Effect.asVoid(authz.invalidateUserCache(userId))),
    )
  }
  if (batch.flush) {
    yield* db.onAfterCommit(batch.flush)
  }
})

function summarize({ changes, approved, names }: Plan, hold?: boolean) {
  const expansions = changes.filter((c) => c.conflict === null && c.expands).length
  const summary = changes.map((c) => {
    if (c.conflict !== null) {
      return {
        subjectId: c.subjectId,
        conflict: c.conflict,
        ...(hold !== undefined && { outcome: 'skipped' as const }),
        ...('canReactivate' in c && c.canReactivate && { canReactivate: true }),
        ...(c.canReleaseHold && { canReleaseHold: true }),
        ...(c.boundUserId && { boundUserId: c.boundUserId, canUnlink: c.canUnlink }),
        ...(c.manualReview?.length && { userId: c.userId, manualReview: c.manualReview }),
      }
    }
    const paused = c.blocked || !!(hold && c.expands)
    const held = hold !== undefined && paused
    const departmentIds = held ? c.current : c.departmentIds
    const nameOf = (id: string) => names.get(id) ?? c.memberships.find((m) => m.id === id)?.name
    return {
      subjectId: c.subjectId,
      userId: c.userId,
      ...(c.boundUserId &&
        (!c.unlinking || hold === undefined) && {
          boundUserId: c.boundUserId,
          canUnlink: c.canUnlink,
        }),
      ...(c.unlinking && { unlinking: true }),
      ...(hold !== undefined && { outcome: held ? ('held' as const) : ('applied' as const) }),
      status: c.status,
      ...(c.reactivating && { reactivating: true }),
      departmentIds,
      departments: departmentIds.flatMap((id) => {
        const name = nameOf(id)
        return name ? [{ id, name }] : []
      }),
      primaryId: held ? (c.primary ?? null) : c.primaryId,
      add: held
        ? []
        : c.add.map((g) => ({
            ...g,
            roleName: approved.get(g.roleId),
            departmentName: nameOf(g.departmentId),
          })),
      removedGrants: c.remove.flatMap(({ roleId, roleName, departmentId, sourceId }) =>
        departmentId
          ? [{ roleId, roleName, departmentId, sourceId, departmentName: nameOf(departmentId) }]
          : [],
      ),
      remove: c.remove.map((g) => g.sourceId),
      unresolved: c.unresolved,
      blocked: paused,
    }
  })

  return { summary, expansions }
}

const summarySchema = EnterpriseSyncResultSchema.shape.summary.unwrap()
const progressSchema = z
  .object({
    mapping: EnterpriseMappingSchema,
    trigger: z.enum(['apply', 'manual', 'timer', 'stream', 'callback']),
    snapshotHash: z.string(),
    batchSize: z.int().positive().max(500),
    proofs: z.array(z.string()).min(1),
    processed: z.int().nonnegative(),
    total: z.int().nonnegative(),
    ttl: z.int().positive(),
    threshold: z.int().positive(),
    hold: z.boolean(),
    reason: z.string().optional(),
    expansions: z.int().nonnegative(),
    summary: summarySchema,
    previousSubjects: z.array(z.string()).optional(),
    subjectId: z.string().optional(),
    externalDepartmentId: z.string().optional(),
  })
  .refine((progress) => progress.summary.length === progress.processed)
type Progress = z.infer<typeof progressSchema>

const reconciliationSource = Effect.fnUntraced(function* (
  connection: Pick<Connector, 'id' | 'tenantId'>,
) {
  const approved = yield* previousRun(connection, true)
  const pending = yield* pendingApplication(connection, approved?.version ?? 0n)
  return pending ?? approved
})

const startSync = Effect.fnUntraced(function* (id: string, command: Command) {
  const { tenantId } = yield* CurrentTenant
  const actor = yield* authorize
  if (command.mode === 'resume') {
    const connector = yield* findConnector({ id, tenantId })
    if (!connector || String(connector.version) !== command.version) {
      return yield* invalid('已有更新的核对，请重新预览')
    }
    const run = yield* interruptedRun(connector, actor.id)
    const resume = progressSchema.safeParse(run?.report).data
    if (!resume) {
      return yield* invalid('没有可恢复的同步批次')
    }
    const trackedSubjectIds = (yield* findBindings(connector)).map((b) => b.subjectId)
    return {
      connector,
      mapping: resume.mapping,
      trackedSubjectIds,
      resume,
      trigger: resume.trigger,
      subjectId: resume.subjectId,
      externalDepartmentId: resume.externalDepartmentId,
      previousSubjects: resume.previousSubjects ?? [],
    }
  }
  const trigger = command.mode === 'reconcile' ? (command.trigger ?? 'manual') : command.mode
  const event = command.mode === 'reconcile' && 'eventHashes' in command ? command : undefined
  const subjectId =
    command.mode === 'reconcile' && 'subjectId' in command ? command.subjectId : undefined
  if (event && (yield* appliedEvent({ id, tenantId }, event.eventHashes))) {
    return null
  }
  // 读取确认状态和预留版本必须串行。未完成的人工确认保留原版本，避免后台核对抢占检查点。
  const connection = { id, tenantId }
  const locked = command.mode === 'reconcile' ? yield* findConnector(connection, true) : null
  const source = locked ? yield* reconciliationSource(connection) : null
  const pending = source && source.state !== 'applied' ? source : null
  const connector = pending ? locked : yield* reserveSync(connection)
  if (!connector) {
    return yield* appError('NOT_FOUND', { resource: '企业连接器' })
  }
  const previous = command.mode === 'reconcile' ? source : yield* previousRun(connector, false)
  if (
    (event && connector.platform !== event.platform) ||
    ((trigger === 'timer' || event) && previous?.actorId !== actor.id)
  ) {
    return yield* invalid('事件来源或映射确认人已变化，请重新发起核对')
  }
  if (
    command.mode === 'apply' &&
    (previous?.state !== 'preview' ||
      previous.actorId !== actor.id ||
      preview.safeParse(previous.report).data?.proof !== command.proof)
  ) {
    return yield* invalid('请重新预览后确认')
  }
  const saved = command.mode === 'reconcile' ? savedMapping.safeParse(previous?.report).data : null
  const mapping =
    command.mode === 'reconcile'
      ? saved?.mapping
      : EnterpriseMappingSchema.safeParse(command.mapping).data
  if (!mapping) {
    return yield* invalid('缺少已确认的映射或映射不合法')
  }
  if (command.mode === 'reconcile') {
    delete mapping.reactivate
    delete mapping.releaseHold
  }
  const trackedSubjectIds = (yield* findBindings(connector)).map((b) => b.subjectId)
  const externalDepartmentId =
    command.mode === 'reconcile' && 'externalDepartmentId' in command
      ? command.externalDepartmentId
      : undefined
  const target = mapping.departments.find((d) => d.externalId === externalDepartmentId)
  if (externalDepartmentId && (!target || subjectId)) {
    return yield* invalid('请选择已确认映射的一个部门或一名成员')
  }
  const previousSubjects = target
    ? (yield* previousDepartmentSubjects(connector, target.departmentId)).map(
        (row) => row.subjectId,
      )
    : []
  return {
    connector,
    mapping,
    trackedSubjectIds,
    trigger,
    pending: pending && { version: pending.version, snapshotHash: saved?.snapshotHash },
    eventHashes: event?.eventHashes,
    subjectId,
    externalDepartmentId,
    previousSubjects,
    resume: undefined,
  }
})

// 只对完整快照分组。按稳定的外部 ID 排序，恢复时不依赖平台分页顺序。
function batchesOf(members: DirectorySnapshot['members'], size: number) {
  const batches: DirectorySnapshot[] = []
  for (let i = 0; i < members.length; i += size) {
    batches.push({ complete: true, members: members.slice(i, i + size) })
  }
  if (!batches.length) {
    batches.push({ complete: true, members: [] })
  }
  return batches
}
const stale = '已被较新的同步替代'
const changed = '预览后数据已变化'
const syncLocked = Effect.fnUntraced(function* (
  id: string,
  command: Command,
  keyring: CredentialKeyring,
  read: DirectoryReader,
  ttl: number,
  threshold: number,
  batchSize: number,
) {
  const start = yield* withCurrentTenant(startSync(id, command))
  if (!start) {
    return { state: 'duplicate' as const }
  }
  const { connector, mapping, trackedSubjectIds, trigger, resume, subjectId } = start
  const { platform, enterpriseId, appId } = connector
  const stop = Effect.fnUntraced(function* (state: 'failed' | 'blocked', reason: string) {
    if (!resume && !start.pending) {
      yield* withCurrentTenant(
        Effect.gen(function* () {
          const actor = yield* authorize
          yield* recordRun(connector, actor.id, state, {
            reason,
            trigger,
            eventHashes: start.eventHashes,
          })
        }),
      )
    }
    return { state, reason }
  })
  yield* assertOutsideTransaction('企业通讯录核对')
  const snapshot: DirectorySnapshot = yield* Effect.tryPromise({
    try: (signal) =>
      read(
        { platform, enterpriseId, appId },
        openCredentials(connector, keyring, connector.credentials),
        {
          platform,
          rootDepartmentIds: mapping.roots,
          trackedSubjectIds,
          roleIds: [...new Set(mapping.rules.flatMap((r) => r.externalRoleId ?? []))],
        },
        signal,
      ),
    catch: () => invalid('通讯录读取失败'),
  }).pipe(Effect.orElseSucceed(() => ({ complete: false, members: [] })))
  const subjects = new Set(snapshot.members.map((m) => m.subjectId))
  const unavailable = new Set(snapshot.unavailableSubjectIds)
  const partial =
    !snapshot.complete &&
    platform === 'feishu' &&
    command.mode === 'reconcile' &&
    unavailable.size > 0
  const tracked = new Set(trackedSubjectIds)
  if (
    (!snapshot.complete && !partial) ||
    (!partial && unavailable.size > 0) ||
    [...unavailable].some((item) => subjects.has(item) || !tracked.has(item)) ||
    subjects.size !== snapshot.members.length ||
    trackedSubjectIds.some((item) => !subjects.has(item) && !unavailable.has(item))
  ) {
    return yield* stop('failed', '通讯录读取不完整')
  }
  if (subjectId && unavailable.has(subjectId)) {
    return yield* stop('blocked', '指定成员缺少行级读取权限')
  }
  if (subjectId && !subjects.has(subjectId)) {
    return yield* stop('blocked', '未找到指定的成员')
  }
  const members = snapshot.members.toSorted((a, b) =>
    a.subjectId < b.subjectId ? -1 : a.subjectId > b.subjectId ? 1 : 0,
  )
  const snapshotHash = digest(members)
  const size = resume?.batchSize ?? batchSize
  const { externalDepartmentId } = start
  const selection = subjectId
    ? new Set([subjectId])
    : externalDepartmentId
      ? new Set(start.previousSubjects)
      : null
  if (selection && externalDepartmentId && !resume) {
    for (const member of members) {
      if (member.departmentIds.includes(externalDepartmentId)) {
        selection.add(member.subjectId)
      }
    }
  }
  const skipped = [...unavailable]
    .filter((item) => !selection || selection.has(item))
    .sort()
    .map((item) => ({
      subjectId: item,
      outcome: 'skipped' as const,
      conflict: '缺少行级读取权限，保留原授权有效期',
    }))
  const batches = batchesOf(
    selection ? members.filter((member) => selection.has(member.subjectId)) : members,
    size,
  )
  if (start.pending) {
    // 未完成确认不能回退到旧映射或续期。反查发现新撤权、明确离职时仍要及时收回来源。
    const pending = start.pending
    for (const batch of batches) {
      const affected = batch.members.filter(
        (m) => m.status !== 'active' || snapshotHash !== pending.snapshotHash,
      )
      if (!affected.length) {
        continue
      }
      const applied = yield* withCurrentTenant(
        Effect.gen(function* () {
          const actor = yield* authorize
          if (
            !(yield* lockVersion(connector)) ||
            (yield* pendingApplication(connector, pending.version - 1n))?.version !==
              pending.version
          ) {
            return false
          }
          const plan = yield* planSync(
            connector,
            mapping,
            { complete: true, members: affected },
            ttl,
            true,
          )
          const withdrawals = plan.changes.filter(
            (c) =>
              c.conflict === null &&
              c.previous &&
              (c.remove.length || (c.status !== 'active' && c.status !== c.previous)),
          )
          yield* writeChanges(connector, actor, withdrawals, trigger, ttl, true, true)
          return true
        }),
      )
      if (!applied) {
        return yield* stop('blocked', stale)
      }
    }
    return yield* stop('blocked', '存在未完成的确认批次，仅处理撤权，请恢复或重新预览确认')
  }
  let progress: Progress
  if (resume) {
    if (
      resume.snapshotHash !== snapshotHash ||
      resume.ttl !== ttl ||
      resume.threshold !== threshold ||
      resume.proofs.length !== batches.length ||
      resume.processed % size !== 0 ||
      resume.processed >= resume.total
    ) {
      return yield* stop('blocked', '快照或授权策略已变化，请重新预览')
    }
    progress = resume
  } else {
    // 先计算所有批次的扩权总人数，再决定是否暂缓新增授权。单人核对不能绕过整批阈值。
    const inspectBatch = Effect.fnUntraced(function* (batch: DirectorySnapshot) {
      yield* authorize
      if (!(yield* lockVersion(connector))) {
        return null
      }
      const plan = yield* planSync(
        connector,
        mapping,
        batch,
        ttl,
        trigger !== 'apply' && trigger !== 'preview',
      )
      return { proof: plan.proof, invalidTargets: plan.invalidTargets, ...summarize(plan) }
    })
    const inspectAll = Effect.fnUntraced(function* () {
      const plans = yield* Effect.forEach(batches, (batch) =>
        withCurrentTenant(inspectBatch(batch)),
      )
      if (!plans.every((plan) => plan !== null)) {
        return null
      }
      let expansions = plans.reduce((count, p) => count + p.expansions, 0)
      if (selection && expansions > 0) {
        const rest = members.filter((member) => !selection.has(member.subjectId))
        for (const batch of batchesOf(rest, size)) {
          if (expansions >= threshold) {
            break
          }
          const extra = yield* withCurrentTenant(inspectBatch(batch))
          if (!extra) {
            return null
          }
          expansions += extra.expansions
        }
      }
      return {
        proofs: plans.map((p) => p.proof),
        invalidTargets: plans.some((p) => p.invalidTargets),
        summary: plans.flatMap((p) => p.summary),
        expansions,
      }
    })
    const plans = yield* inspectAll().pipe(Effect.result)
    if (plans._tag === 'Failure') {
      if (plans.failure.code !== 'VALIDATION_ERROR') {
        return yield* plans.failure
      }
      return yield* stop('blocked', '部门或成员校验未通过')
    }
    if (!plans.success) {
      return yield* stop('blocked', stale)
    }
    const { summary, proofs, expansions } = plans.success
    const proof = digest([proofs, snapshotHash, threshold, connector.credentials])
    if (command.mode === 'preview') {
      const saved = yield* withCurrentTenant(
        Effect.gen(function* () {
          const actor = yield* authorize
          if (!(yield* lockVersion(connector))) {
            return false
          }
          yield* recordRun(connector, actor.id, 'preview', {
            proof,
            summary,
            expansions,
            trigger,
            mapping,
          })
          return true
        }),
      )
      if (!saved) {
        return yield* stop('blocked', stale)
      }
      return { state: 'preview' as const, proof, summary, expansions }
    }
    if (command.mode === 'apply' && command.proof !== proof) {
      return yield* stop('blocked', changed)
    }
    if (trigger === 'preview') {
      return yield* invalid('不允许恢复预览')
    }
    const reason = plans.success.invalidTargets
      ? '部门映射失效，仅处理已确认的离职'
      : partial
        ? '部分成员缺少行级读取权限，已跳过这些成员并暂停扩权'
        : undefined
    const hold = command.mode === 'reconcile' && (expansions >= threshold || !!reason)
    progress = {
      mapping,
      trigger,
      summary: [],
      previousSubjects: externalDepartmentId ? summary.map((row) => row.subjectId) : undefined,
      expansions,
      hold,
      reason,
      processed: 0,
      total: summary.length + skipped.length,
      proofs,
      snapshotHash,
      ttl,
      threshold,
      batchSize: size,
      subjectId,
      externalDepartmentId,
    }
    const saved = yield* withCurrentTenant(
      Effect.gen(function* () {
        const actor = yield* authorize
        if (!(yield* lockVersion(connector))) {
          return false
        }
        yield* recordRun(connector, actor.id, 'running', {
          ...progress,
          eventHashes: start.eventHashes,
        })
        return true
      }),
    )
    if (!saved) {
      return yield* stop('blocked', stale)
    }
  }
  const finalState = progress.hold ? ('blocked' as const) : ('applied' as const)
  const committed = [...progress.summary]
  for (const [index, batch] of batches.entries()) {
    const offset = index * size
    if (offset < progress.processed) {
      continue
    }
    const commit = yield* withCurrentTenant(
      Effect.gen(function* () {
        const actor = yield* authorize
        if (!(yield* lockVersion(connector))) {
          return stale
        }
        const plan = yield* planSync(
          connector,
          mapping,
          batch,
          ttl,
          trigger !== 'apply' && trigger !== 'preview',
        )
        if (plan.proof !== progress.proofs[index]) {
          yield* advanceRun(connector, offset, offset, 'blocked', changed)
          return changed
        }
        const state = index === batches.length - 1 ? finalState : 'running'
        const { summary } = summarize(plan, progress.hold)
        // 无权限成员只在最后一批追加结果，避免影响已提交批次的恢复偏移。
        const outcomes = state === 'running' ? summary : [...summary, ...skipped]
        if (
          !(yield* advanceRun(
            connector,
            offset,
            offset + outcomes.length,
            state,
            progress.reason,
            outcomes,
            !progress.subjectId && !progress.externalDepartmentId,
          ))
        ) {
          return stale
        }
        yield* writeChanges(connector, actor, plan.changes, trigger, ttl, progress.hold)
        return outcomes
      }),
    ).pipe(Effect.result)
    if (commit._tag === 'Failure') {
      if (commit.failure.code !== 'INTERNAL_SERVER_ERROR' && commit.failure.code !== 'CONFLICT') {
        return yield* commit.failure
      }
      return { state: 'blocked' as const, reason: '本批次未提交，可从同步记录重新核对并恢复' }
    }
    if (typeof commit.success === 'string') {
      return { state: 'blocked' as const, reason: commit.success }
    }
    committed.push(...commit.success)
  }
  return {
    state: finalState,
    ...(progress.reason && { reason: progress.reason }),
    summary: committed,
    expansions: progress.expansions,
  }
})

export const syncEnterprise = Effect.fn('enterprise.sync')(function* (
  id: string,
  command: Command,
  keyring: CredentialKeyring,
  read: DirectoryReader = readEnterpriseDirectory,
) {
  if (!hasDepartmentScope) {
    return yield* invalid('未安装部门模块')
  }
  const { tenantId } = yield* CurrentTenant
  const env = yield* EnvService
  const ttl = env.ENTERPRISE_GRANT_TTL_SECONDS
  const threshold = env.ENTERPRISE_EXPANSION_THRESHOLD
  if (!ttl || !threshold || !z.uuid().safeParse(id).success) {
    return yield* invalid('缺少企业授权有效期、扩权阈值或连接器标识')
  }
  yield* assertOutsideTransaction('企业同步')
  if (command.mode === 'apply') {
    const ctx = yield* CurrentRequestContext
    const actor = yield* CurrentActor
    if (ctx?.user?.id !== actor.id || ctx.authMode !== 'cookie') {
      return yield* appError('UNAUTHORIZED')
    }
    yield* guardStepUp(ctx, 'always', ['enterpriseIdentity', 'confirm'], {
      id,
      tenantId,
      proof: command.proof,
    })
  }
  const redis = yield* RedisService
  return yield* redis.withLock(
    tenantScopedKey(tenantId, 'enterprise', id),
    { ttlMs: 30000, retryAttempts: 0 },
    syncLocked(id, command, keyring, read, ttl, threshold, env.ENTERPRISE_SYNC_BATCH_SIZE),
  )
})

// 后台沿用管理员确认的映射和确认人。确认未完成时仅允许撤权。
export const approvedSource = Effect.fnUntraced(function* (id: string) {
  const { tenantId } = yield* CurrentTenant
  return yield* withCurrentTenant(
    Effect.gen(function* () {
      const approved = yield* reconciliationSource({ id, tenantId })
      if (!approved || !savedMapping.safeParse(approved.report).success) {
        return yield* invalid('尚无已确认的企业映射')
      }
      const actor = yield* lockApprovalBusinessActor(approved.actorId, 'user:write')
      if (!actor.isSuperAdmin || actor.enterpriseManaged) {
        return yield* appError('FORBIDDEN', { action: 'user:write' })
      }
      const connector = yield* findConnector({ id, tenantId })
      if (!connector) {
        return yield* appError('NOT_FOUND', { resource: '企业连接器' })
      }
      return { actor, connector }
    }),
  )
})
export const reconcileEnterprise = Effect.fn('enterprise.reconcile')(function* (
  id: string,
  keyring: CredentialKeyring,
  event?: EventBatch,
  read: DirectoryReader = readEnterpriseDirectory,
) {
  const { actor, connector } = yield* approvedSource(id)
  if (event && (connector.platform !== event.platform || !event.eventHashes.length)) {
    return yield* invalid('事件来源无效')
  }
  const command: Command = event
    ? { mode: 'reconcile', ...event }
    : { mode: 'reconcile', trigger: 'timer' }
  return yield* syncEnterprise(id, command, keyring, read).pipe(
    Effect.provideService(CurrentActor, actor),
    Effect.provideService(CurrentRequestContext, {
      user: actor,
      sessionId: null,
      authMode: 'public',
      traceId: randomUUID(),
      ipAddress: null,
      userAgent: null,
    }),
  )
})

// 单租户管理入口只信任部署方指定的租户。请求体没有租户、密钥或自定义平台地址。
const adminConfig = Effect.fnUntraced(function* () {
  const actor = yield* CurrentActor
  const ctx = yield* CurrentRequestContext
  if (
    !ctx?.cookieOnly ||
    ctx.authMode !== 'cookie' ||
    !ctx.sessionId ||
    ctx.user?.id !== actor.id
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  if (!actor.isSuperAdmin || actor.enterpriseManaged || !hasDepartmentScope) {
    return yield* appError('FORBIDDEN', { action: 'user:write' })
  }
  const env = yield* EnvService
  if (
    !env.ENTERPRISE_SYNC_CONFIG_FILE ||
    !env.ENTERPRISE_GRANT_TTL_SECONDS ||
    !env.ENTERPRISE_EXPANSION_THRESHOLD
  ) {
    return null
  }
  const config = yield* loadEnterpriseConfig(env.ENTERPRISE_SYNC_CONFIG_FILE).pipe(
    Effect.mapError(() => invalid('企业身份配置不可用')),
  )
  if (!config.tenantId) {
    return yield* invalid('企业管理端未配置租户')
  }
  return { ...config, tenantId: config.tenantId }
})

export const approveRecovery = Effect.fn('enterprise.approveRecovery')(function* (input: {
  id: string
  subjectId: string
  requestId: string
}) {
  const config = yield* adminConfig()
  const env = yield* EnvService
  const ttl = env.ENTERPRISE_GRANT_TTL_SECONDS
  const conflict = () =>
    appError(
      'CONFLICT',
      { resource: '验证器换绑申请' },
      { why: '申请已过期、身份不匹配或无法确认在职状态，请重新申请' },
    )
  if (
    !ttl ||
    !config ||
    !config.login.some((item) => item.connectorId === input.id && (item.web || item.client))
  ) {
    return yield* conflict()
  }
  const inbox = Option.getOrUndefined(yield* Effect.serviceOption(InboxService))
  if (!inbox) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '无法发送换绑通知' })
  }
  const pending = yield* readReplacement(env.BETTER_AUTH_SECRET, input.requestId)
  if (
    !pending ||
    pending.tenantId !== config.tenantId ||
    pending.id !== input.id ||
    pending.subjectId !== input.subjectId
  ) {
    return yield* conflict()
  }
  const { tenantId, userId, epoch } = pending
  const verificationError = (error: unknown) =>
    error instanceof AppError && error.code !== 'UNAUTHORIZED' ? error : conflict()
  const source = yield* enterpriseLoginEligibility
    .source(tenantId, input.id, ttl)
    .pipe(Effect.mapError(verificationError))
  if (!source || enterpriseLoginRevision(source) !== pending.revision) {
    return yield* conflict()
  }
  const account = yield* enterpriseLoginEligibility
    .binding(source.connector, input.subjectId, ttl)
    .pipe(Effect.mapError(verificationError))
  if (
    !account?.enterpriseManaged ||
    !account.twoFactorEnabled ||
    account.bindingId !== pending.bindingId ||
    account.userId !== userId ||
    account.epoch !== epoch
  ) {
    return yield* conflict()
  }
  const credentials = yield* Effect.try({
    try: () => openCredentials(source.connector, config.keyring, source.connector.credentials),
    catch: conflict,
  })
  // 复用扫码登录的实时在职反查与离职撤权路径，外部请求在写事务之前完成。
  const verified = yield* enterpriseLoginEligibility
    .verify(source, credentials, input.subjectId, account, ttl)
    .pipe(Effect.mapError(verificationError))
  if (!verified) {
    return yield* conflict()
  }
  const db = yield* DbService
  return yield* db.withTenant(
    tenantId,
    Effect.gen(function* () {
      if (!(yield* lockVersion(source.connector))) {
        return yield* conflict()
      }
      const actor = yield* authorize
      const live = yield* enterpriseLoginEligibility
        .binding(source.connector, input.subjectId, ttl)
        .pipe(Effect.mapError(verificationError))
      if (
        !live ||
        live.bindingId !== pending.bindingId ||
        live.userId !== userId ||
        actor.id === userId ||
        !(yield* replaceManagedFactor(userId, epoch, pending.secret, pending.backupCodes)) ||
        pending.expiresAt <= (yield* currentInstant).epochMilliseconds
      ) {
        return yield* conflict()
      }
      const sessions = yield* SessionStoreService
      yield* sessions.revokeUserSessions(userId)
      const audit = yield* AuditService
      yield* audit
        .record('user', {
          action: 'enterprise:recover-factor',
          resourceId: userId,
          afterSnapshot: { connectorId: input.id, bindingId: pending.bindingId },
        })
        .pipe(withAuditActor(actor))
      yield* inbox.deliver({
        recipientId: userId,
        category: 'security',
        title: '企业账号验证器已换绑',
        content:
          '管理员已复核本次申请。旧验证器、旧备用码和全部会话均已失效。若非本人申请，请立即联系管理员。',
      })
      const authz = yield* AuthzService
      yield* db.onAfterCommit(authz.invalidateUserCache(userId))
      const hub = Option.getOrUndefined(yield* Effect.serviceOption(SseHubService))
      if (hub) {
        yield* db.onAfterCommit(hub.disconnectUser(userId))
      }
      return { ok: true as const }
    }),
  )
})

export const enterpriseStatus = Effect.fn('enterprise.status')(function* () {
  const config = yield* adminConfig()
  if (!config) {
    return { configured: false, applications: [], connectors: [] }
  }
  const { tenantId } = config
  const rows = yield* withCurrentTenant(Effect.andThen(authorize, listConnectors(tenantId))).pipe(
    Effect.provideService(CurrentTenant, { tenantId }),
  )
  return {
    configured: true,
    applications: config.applications.map(({ platform, enterpriseId, appId }) => ({
      platform,
      enterpriseId,
      appId,
    })),
    connectors: rows.map(({ mapping, hold, lastSuccessAt, reason, ...row }) => ({
      ...row,
      lastSuccessAt: lastSuccessAt?.toString() ?? null,
      reason: reason ?? (hold === 'true' ? '批量扩权待重新预览确认' : null),
      mapping: EnterpriseMappingSchema.safeParse(mapping).data ?? null,
    })),
  }
})

function configuredCredentials(
  applications: (Application & EnterpriseCredentials)[],
  app: Application,
) {
  const match = applications.find(
    (a) =>
      a.platform === app.platform && a.enterpriseId === app.enterpriseId && a.appId === app.appId,
  )
  return (
    match && {
      appSecret: match.appSecret,
      token: match.token,
      aesKey: match.aesKey,
      dingtalkHrm: match.dingtalkHrm,
    }
  )
}

export const connectApplication = Effect.fn('enterprise.connectApplication')(function* (
  app: Application,
) {
  const config = yield* adminConfig()
  const secrets = config && configuredCredentials(config.applications, app)
  if (!config || !secrets) {
    return yield* invalid('企业应用未配置')
  }
  const id = yield* connectEnterprise(app, config.keyring, secrets).pipe(
    Effect.provideService(CurrentTenant, { tenantId: config.tenantId }),
  )
  return { id }
})

export const rotateApplication = Effect.fn('enterprise.rotateApplication')(function* (id: string) {
  const config = yield* adminConfig()
  if (!config) {
    return yield* invalid('企业应用未配置')
  }
  const { tenantId, keyring, applications } = config
  const audit = yield* AuditService
  return yield* withCurrentTenant(
    Effect.gen(function* () {
      const actor = yield* authorize
      const connector = yield* reserveSync({ id, tenantId })
      const secrets = connector && configuredCredentials(applications, connector)
      if (!connector || !secrets) {
        return yield* invalid('未找到同一企业应用的预置凭证')
      }
      const credentials = yield* Effect.try({
        try: () => sealCredentials(connector, keyring, secrets),
        catch: () => invalid('企业凭证不可用'),
      })
      yield* replaceCredentials(connector, credentials)
      const { platform, enterpriseId, appId } = connector
      yield* audit
        .record('enterprise_connector', {
          action: 'enterprise:rotate',
          resourceId: id,
          afterSnapshot: { platform, enterpriseId, appId },
        })
        .pipe(withAuditActor(actor))
      return { id }
    }),
  ).pipe(Effect.provideService(CurrentTenant, { tenantId }))
})

export const runSync = Effect.fn('enterprise.runSync')(function* (id: string, command: Command) {
  const config = yield* adminConfig()
  if (!config) {
    return yield* invalid('企业同步未配置')
  }
  return yield* syncEnterprise(id, command, config.keyring).pipe(
    Effect.provideService(CurrentTenant, { tenantId: config.tenantId }),
  )
})

const publicReport = z.object({
  trigger: z.string(),
  reason: z.string().optional(),
  hold: z.boolean().optional(),
  processed: z.int().nonnegative().optional(),
  total: z.int().nonnegative().optional(),
  summary: summarySchema.optional(),
  mapping: EnterpriseMappingSchema.optional(),
})
export const enterpriseHistory = Effect.fn('enterprise.history')(function* (
  id: string,
  before?: string,
) {
  const config = yield* adminConfig()
  if (!config) {
    return yield* invalid('企业同步未配置')
  }
  const { tenantId } = config
  return yield* withCurrentTenant(
    Effect.gen(function* () {
      const actor = yield* authorize
      const rows = yield* syncHistory({ id, tenantId }, before)
      const items: EnterpriseHistory['items'] = rows.slice(0, 10).map((row) => {
        const report = publicReport.safeParse(row.report).data
        const superseded = row.state === 'running' && row.currentVersion !== row.version
        const total = report?.total ?? report?.summary?.length ?? 0
        const resumable =
          row.state === 'running' &&
          !superseded &&
          actor.id === row.actorId &&
          progressSchema.safeParse(row.report).success
        return {
          version: String(row.version),
          createdAt: row.createdAt.toString(),
          state: superseded ? 'blocked' : row.state,
          trigger: report?.trigger ?? 'unknown',
          reason: superseded
            ? stale
            : (report?.reason ?? (report?.hold ? '批量扩权待重新预览确认' : undefined)),
          processed: report?.processed ?? 0,
          total,
          resumable,
          summary: report?.summary ?? [],
          mapping: report?.mapping
            ? { ...report.mapping, reactivate: undefined, releaseHold: undefined }
            : null,
        }
      })
      return { items, next: rows.length > 10 ? items.at(-1)!.version : null }
    }),
  ).pipe(Effect.provideService(CurrentTenant, { tenantId }))
})

export const inspectEnterprise = Effect.fn('enterprise.inspect')(function* (
  id: string,
  roots: string[],
  roleIds: string[],
) {
  const config = yield* adminConfig()
  if (!config) {
    return yield* invalid('企业同步未配置')
  }
  const { tenantId } = config
  const redis = yield* RedisService
  const inspect = Effect.gen(function* () {
    const connector = yield* withCurrentTenant(
      Effect.andThen(authorize, findConnector({ id, tenantId })),
    )
    if (!connector) {
      return yield* appError('NOT_FOUND', { resource: '企业连接器' })
    }
    const { platform, enterpriseId, appId } = connector
    yield* assertOutsideTransaction('企业权限探测')
    const credentials = yield* Effect.try({
      try: () => openCredentials(connector, config.keyring, connector.credentials),
      catch: () => invalid('企业应用凭证不可用'),
    })
    const probe = (ids: string[]) =>
      Effect.tryPromise({
        try: (signal) =>
          readEnterpriseDirectory(
            { platform, enterpriseId, appId },
            credentials,
            {
              platform,
              includeTree: true,
              rootDepartmentIds: roots,
              roleIds: ids,
            },
            signal,
          ),
        catch: () => invalid('企业通讯录探测失败'),
      })
    const requested = yield* probe(roleIds)
    // 缺少角色权限时仍展示能读取的组织。探测数据只供预览，禁止作为同步输入。
    const snapshot = !requested.complete && roleIds.length ? yield* probe([]) : requested
    const linked = yield* withCurrentTenant(Effect.andThen(authorize, bindingAccounts(connector)))
    const bound = new Map(linked.map((item) => [item.subjectId, item]))
    const visible = snapshot.members.filter((m) => m.status === 'active')
    const missingPrimary = visible.filter((m) => !m.primaryId).length
    const missingScope = visible.some((m) => m.roles.some((r) => !r.departmentIds))
    const configured =
      config.callbacks.some((c) => c.connectorId === id) ||
      config.jobs.some((j) => j.connectorId === id && (j.dingtalkStream || j.feishuStream))
    const capabilities: EnterpriseInspection['capabilities'] = [
      {
        key: 'departments',
        state: snapshot.complete ? 'available' : 'unverified',
        detail: snapshot.complete
          ? '已读取指定根部门下的可见层级'
          : '请检查凭证、根部门和组织读取权限',
      },
      {
        key: 'members',
        state: snapshot.complete ? 'available' : 'unverified',
        detail: snapshot.complete
          ? '可读取可见范围的成员标识与任职'
          : '尚未取得完整的部门和成员响应',
      },
      {
        key: 'primary',
        state: !visible.length ? 'unverified' : missingPrimary ? 'limited' : 'available',
        detail: !visible.length
          ? '缺少可验证的在职成员'
          : missingPrimary
            ? '部分成员缺少可见主部门，请逐人指定'
            : '可见成员均返回主部门',
      },
      {
        key: 'leaders',
        state: visible.length ? 'available' : 'unverified',
        detail: visible.length ? '已解析部门负责人字段' : '尚无在职成员可核对',
      },
      {
        key: 'roles',
        state: !roleIds.length
          ? 'unverified'
          : !requested.complete || missingScope
            ? 'limited'
            : 'available',
        detail: !roleIds.length
          ? '填写外部角色或标签标识后可探测'
          : !requested.complete
            ? '含角色的查询未完成，请核实角色标识、授权与限流'
            : missingScope
              ? '部分成员缺少独立管理范围，相关映射暂停'
              : '已读取指定角色或标签，未核实未指定的角色',
      },
      {
        key: 'events',
        state: 'unverified',
        detail: configured
          ? '已在当前配置声明事件接收，仍需平台投递验证'
          : platform === 'wecom'
            ? '普通应用使用定时核对，接收通讯录事件需配置同步助手'
            : '当前实例未配置事件接收，可配置独立 Worker 定时核对',
      },
    ]
    return {
      complete: requested.complete,
      reason: requested.complete ? undefined : (requested.reason ?? '权限探测未完成'),
      departments: snapshot.departments ?? [],
      members: snapshot.members.map(
        ({ subjectId, departmentIds, primaryId, leaderDepartmentIds, status, roles }) => ({
          subjectId,
          departmentIds: [...departmentIds],
          primaryId,
          leaderDepartmentIds: [...leaderDepartmentIds],
          status,
          roleIds: [...new Set(roles.map((r) => r.id))],
          boundUserId: bound.get(subjectId)?.userId,
          canUnlink: bound.get(subjectId)?.canUnlink,
        }),
      ),
      capabilities,
    }
  })
  return yield* redis
    .withLock(
      tenantScopedKey(tenantId, 'enterprise', id),
      { ttlMs: 30000, retryAttempts: 0 },
      inspect,
    )
    .pipe(Effect.provideService(CurrentTenant, { tenantId }))
})

// 回调仅按服务端配置解析来源，验签前不锁定管理员或发起外部请求。
export const eventSource = Effect.fnUntraced(function* (id: string, keyring: CredentialKeyring) {
  if (!hasDepartmentScope) {
    return yield* invalid('未安装部门模块')
  }
  const { tenantId } = yield* CurrentTenant
  const connector = yield* withCurrentTenant(findConnector({ id, tenantId }))
  if (!connector) {
    return yield* appError('NOT_FOUND', { resource: '企业连接器' })
  }
  const { platform, enterpriseId, appId } = connector
  const credentials = yield* Effect.try({
    try: () => openCredentials(connector, keyring, connector.credentials),
    catch: () => invalid('企业凭证不可用'),
  })
  return { app: { platform, enterpriseId, appId }, credentials }
})
