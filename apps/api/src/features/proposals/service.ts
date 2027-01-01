import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { createDictItem } from '#features/dicts/service'
import { noticeProposal } from '#features/notices/proposal'
import { lockDisableTargets, previewDisable } from '#features/users/queries'
import { batchUpdateUserStatus } from '#features/users/service'
import { CurrentAuditLogCollector, withAuditActor } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import * as Database from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { ProposalExports } from '#shared/controlled-export'
import { currentInstant } from '#shared/current-instant'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { appError, type AppError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { authorityDigest, digest } from '#shared/proposal-digest'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  isPermission,
  ProposedChangeSchema,
  ProposalDiffSchema,
  ProposalResultSchema,
  type ProposalCard,
  type ProposalDecision,
  type ProposalDiff,
  type ProposalResult,
  type ProposedChange,
} from '@verluma/contract'

import { requiredActions } from './logic.ts'
import { DelegationCheck, newProposalsEnabled, reviewEnabled } from './ports.ts'
import {
  lockParticipantRolesRepo,
  advanceRepo,
  byRetryKeyRepo,
  embeddedExportsRepo,
  exportRowsRepo,
  insertProposalRepo,
  itemParentRepo,
  pageRepo,
  readProposalRepo,
  type ProposalRow,
} from './repo.ts'

function lockDisableParticipants(ids: string[]) {
  return lockDisableTargets(ids).pipe(Effect.andThen(lockParticipantRolesRepo(ids)))
}

function binding(
  row: Pick<
    ProposalRow,
    | 'retryKey'
    | 'actorId'
    | 'departmentId'
    | 'authorityHash'
    | 'source'
    | 'client'
    | 'callId'
    | 'delegation'
    | 'change'
    | 'diff'
    | 'revision'
    | 'expiresAt'
  >,
) {
  return digest([
    row.retryKey,
    row.actorId,
    row.departmentId,
    row.authorityHash,
    row.source,
    row.client,
    row.callId,
    row.delegation,
    row.change,
    row.diff,
    row.revision,
    row.expiresAt.toString(),
  ])
}

const revision = 2
const missing = () => appError('NOT_FOUND', { resource: '受控操作' })
// 仅当前访问者的身份失效可触发管理台登出。原委托或另一方不可用时不披露账号状态。
function participantError(error: AppError) {
  return [
    'UNAUTHORIZED',
    'ACCOUNT_DISABLED',
    'PASSWORD_CHANGE_REQUIRED',
    'TWO_FACTOR_REQUIRED',
  ].includes(error.code)
    ? missing()
    : error
}
const conflict = () =>
  appError('CONFLICT', { resource: '受控操作' }, { message: '提案已变化或失效，请先核对最新回执' })
const unavailable = () => appError('UNPROCESSABLE_ENTITY', { reason: '当前未开放此操作' })
const trustedProposalSession = Effect.fnUntraced(function* () {
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  if (
    request?.authMode !== 'cookie' ||
    !request.sessionId ||
    request.user?.id !== actor.id ||
    !(yield* (yield* SessionStoreService).hasActiveSession(request.sessionId, actor.id))
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  return { actor, sessionId: request.sessionId, traceId: request.traceId }
})
const trustedActor = () => trustedProposalSession().pipe(Effect.map(({ actor }) => actor.id))

export const proposalCapabilities = Effect.fn('proposals.capabilities')(function* () {
  const { actor } = yield* trustedProposalSession()
  if (!reviewEnabled()) {
    return { inbox: false }
  }
  // 提案回执独立于聊天和交接链接。仅安装外部助手时也能从本人收件箱查回。
  if ((yield* pageRepo(actor.id, undefined, 1)).length) {
    return { inbox: true }
  }
  const registry = yield* ModuleRegistry
  if (!registry.activeModuleIds.includes('ai') || !registry.approvalRequirement) {
    return { inbox: false }
  }
  const reviewer = requiredActions('disable', true)
  const initiator = [...requiredActions('disable', false), 'ai:use', 'ai:mutate']
  const allowed = new Set<string>(
    yield* (yield* AuthzService).evaluateAllowedActions(
      toAuthzPrincipalSlice(actor),
      GLOBAL_RESOURCE,
      [...new Set([...reviewer, ...initiator])].filter(isPermission),
    ),
  )
  return {
    inbox: [reviewer, initiator].some((actions) => actions.every((action) => allowed.has(action))),
  }
})

const checkActor = Effect.fnUntraced(function* (
  id: string,
  kind: ProposedChange['kind'],
  source: ProposalRow['source'],
  reviewer = false,
) {
  const registry = yield* ModuleRegistry
  if (
    !registry.activeModuleIds.includes(source === 'external' ? 'external' : 'ai') ||
    (kind === 'disable' && !registry.approvalRequirement) ||
    (kind === 'export' && Option.isNone(yield* Effect.serviceOption(ProposalExports))) ||
    (source === 'external' && kind !== 'item' && kind !== 'notice')
  ) {
    return yield* unavailable()
  }
  const actions: string[] = requiredActions(kind, reviewer)
  if (source === 'embedded' && !reviewer) {
    actions.push('ai:use', 'ai:mutate')
  }
  const [read, ...remaining] = actions
  if (!read || !isPermission(read)) {
    return yield* unavailable()
  }
  const actor = yield* lockApprovalBusinessActor(id, read)
  const authz = yield* AuthzService
  for (const action of remaining) {
    if (!isPermission(action)) {
      return yield* unavailable()
    }
    yield* authz.authorize({
      principal: toAuthzPrincipalSlice(actor),
      resource: GLOBAL_RESOURCE,
      action,
    })
  }
  return actor
})

const snapshot = Effect.fnUntraced(function* (change: ProposedChange, actors: AuthenticatedUser[]) {
  return yield* match(change)
    .with({ kind: 'notice' }, noticeProposal.preview)
    .with({ kind: 'item' }, (item) =>
      itemParentRepo(item.code, item.value).pipe(
        Effect.map((parent) =>
          parent ? { kind: item.kind, parent, label: item.label, value: item.value } : null,
        ),
      ),
    )
    .with({ kind: 'disable' }, (batch) =>
      previewDisable(batch.ids, actors).pipe(
        Effect.map(({ active, rows }) => (active ? { kind: batch.kind, targets: rows } : null)),
      ),
    )
    .with({ kind: 'export' }, (selection) =>
      exportRowsRepo(selection.status, selection.keyword).pipe(
        Effect.map((rows) =>
          rows.length > 0 && rows.length <= 100 ? { ...selection, rows } : null,
        ),
      ),
    )
    .exhaustive()
})

type Origin =
  | { source: 'embedded'; callId: string; key: string }
  | { source: 'external'; client: string; callId: string; key: string; delegation: unknown }

function embeddedMessageKey(actorId: string, messageId: string) {
  return JSON.stringify([actorId, 'embedded', 'admin', 'proposeChange', messageId])
}

// 只返回已确认操作的定位依据。未决或不再匹配的记录仍参与消歧，不得跳过它选中另一次任务。
export const embeddedExportTargets = Effect.fnUntraced(function* (messageIds: readonly string[]) {
  const actor = yield* CurrentActor
  const rows = yield* embeddedExportsRepo(
    actor.id,
    messageIds.map((id) => embeddedMessageKey(actor.id, id)),
  )
  return rows.map((row) =>
    row.departmentId === actor.departmentId &&
    row.revision === revision &&
    row.state === 'confirmed' &&
    row.result?.kind === 'export' &&
    ProposalResultSchema.validate(row.result) &&
    binding(row) === row.digest
      ? row.result.id
      : null,
  )
})

const checkDelegation = Effect.fnUntraced(function* (
  value: unknown,
  actorId: string,
  client: string,
  kind: ProposedChange['kind'],
) {
  const check = yield* Effect.serviceOption(DelegationCheck)
  if (Option.isNone(check)) {
    return yield* unavailable()
  }
  return yield* check.value(value, actorId, client, kind).pipe(Effect.mapError(participantError))
})

export const propose = Effect.fn('proposals.create')(function* (
  input: ProposedChange,
  origin: Origin,
) {
  if (!newProposalsEnabled()) {
    return yield* unavailable()
  }
  const actorId = origin.source === 'embedded' ? yield* trustedActor() : (yield* CurrentActor).id
  const parsed = ProposedChangeSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const change = parsed.data
  if (change.kind === 'disable') {
    change.ids = change.ids.map((id) => id.toLowerCase()).sort()
    if (new Set(change.ids).size !== change.ids.length) {
      return yield* appError('VALIDATION_ERROR')
    }
  }
  const client = origin.source === 'external' ? origin.client : 'admin'
  const retryKey =
    origin.source === 'embedded'
      ? embeddedMessageKey(actorId, origin.key)
      : JSON.stringify([actorId, origin.source, client, change.kind, origin.key])
  const db = yield* Database.DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      if (change.kind === 'disable') {
        yield* lockDisableParticipants([actorId, ...change.ids])
      }
      const actor = yield* checkActor(actorId, change.kind, origin.source)
      // 只冻结此操作所需范围。同一原会话追加无关范围后仍可按原键查回执。
      const delegation =
        origin.source === 'external'
          ? yield* checkDelegation(origin.delegation, actorId, client, change.kind)
          : null
      const existing = yield* byRetryKeyRepo(retryKey)
      if (existing) {
        if (
          existing.revision !== revision ||
          existing.authorityHash !== authorityDigest(actor) ||
          digest(existing.change) !== digest(change) ||
          existing.digest !== binding(existing)
        ) {
          return yield* conflict()
        }
        const original =
          origin.source === 'external'
            ? yield* checkDelegation(existing.delegation, actorId, client, change.kind)
            : existing.delegation
        if (digest(original) !== digest(delegation)) {
          return yield* conflict()
        }
        const expired =
          pending(existing) &&
          Temporal.Instant.compare(existing.expiresAt, yield* currentInstant) <= 0
        return { id: existing.id, state: expired ? ('expired' as const) : existing.state }
      }
      if (change.kind === 'export') {
        const adapter = yield* Effect.serviceOption(ProposalExports)
        if (Option.isNone(adapter)) {
          return yield* unavailable()
        }
        yield* adapter.value.requireCsv
      }
      const diff = yield* snapshot(change, [actor])
      if (!diff) {
        return yield* conflict()
      }
      const data = {
        actorId,
        departmentId: actor.departmentId,
        authorityHash: authorityDigest(actor),
        source: origin.source,
        client,
        callId: origin.callId,
        delegation,
        retryKey,
        change,
        diff,
        revision,
        expiresAt: (yield* currentInstant).add({ minutes: change.kind === 'disable' ? 60 : 15 }),
      }
      const row = yield* insertProposalRepo({ ...data, digest: binding(data) })
      if (!row) {
        return yield* conflict()
      }
      return { id: row.id, state: row.state }
    }),
  )
})

export const listProposals = Effect.fn('proposals.list')(function* (before?: string) {
  const actor = yield* trustedActor()
  const now = yield* currentInstant
  return (yield* pageRepo(actor, before)).map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toString(),
    assigned: row.reviewerId === actor,
    closed:
      row.revision !== revision ||
      !pending(row) ||
      Temporal.Instant.compare(row.expiresAt, now) <= 0,
  }))
})
function pending(row: Pick<ProposalRow, 'state'>) {
  return row.state === 'pending' || row.state === 'review'
}

const runChange = Effect.fnUntraced(function* (diff: ProposalDiff) {
  return yield* match(diff)
    .with({ kind: 'notice' }, noticeProposal.execute)
    .with(
      { kind: 'item' },
      Effect.fnUntraced(function* ({ parent, label, value }) {
        const item = yield* createDictItem({
          dictTypeId: parent.id,
          label,
          value,
          status: 'active',
          sortOrder: 0,
        })
        if (item.value !== value || item.label !== label || item.dictTypeId !== parent.id) {
          return yield* conflict()
        }
        return { kind: 'item' as const, id: item.id, value: item.value }
      }),
    )
    .with(
      { kind: 'disable' },
      Effect.fnUntraced(function* ({ targets: rows }: Extract<ProposalDiff, { kind: 'disable' }>) {
        const ids = rows.map((r) => r.id)
        const result = yield* batchUpdateUserStatus({ ids, status: 'disabled' })
        if (result.updatedCount !== ids.length) {
          return yield* conflict()
        }
        return { kind: 'disable' as const, ids }
      }),
    )
    .with(
      { kind: 'export' },
      Effect.fnUntraced(function* (change) {
        const adapter = yield* Effect.serviceOption(ProposalExports)
        if (Option.isNone(adapter)) {
          return yield* unavailable()
        }
        return {
          kind: 'export' as const,
          id: yield* adapter.value.accept({
            status: change.status,
            keyword: change.keyword,
            digest: digest(change.rows),
          }),
        }
      }),
    )
    .exhaustive()
})

const advance = Effect.fnUntraced(function* (
  row: ProposalRow,
  patch: Parameters<typeof advanceRepo>[2],
) {
  const next = yield* advanceRepo(row, yield* currentInstant, patch)
  if (!next) {
    return yield* conflict()
  }
  return next
})

const resolveDecision = Effect.fnUntraced(function* (
  row: ProposalRow,
  actor: AuthenticatedUser,
  viewer: string,
  input: ProposalDecision,
  reviewer?: AuthenticatedUser,
) {
  const { decision } = input
  const owner = viewer === row.actorId
  const independent = row.change.kind === 'disable'
  const now = yield* currentInstant
  if (decision.action === 'cancel' && owner) {
    return yield* advance(row, { state: 'cancelled', decidedBy: viewer, decidedAt: now })
  }
  if (
    decision.action === 'reject' &&
    (row.state === 'review' ? reviewer?.id === viewer : owner && !independent)
  ) {
    return yield* advance(row, { state: 'rejected', decidedBy: viewer, decidedAt: now })
  }
  if (decision.action === 'approve' ? !reviewEnabled() : !newProposalsEnabled()) {
    return yield* unavailable()
  }
  const submit = decision.action === 'submit' && independent && owner && row.state === 'pending'
  const approve =
    decision.action === 'approve' &&
    independent &&
    !owner &&
    row.state === 'review' &&
    row.reviewerId === viewer
  const confirm = decision.action === 'confirm' && !independent && owner && row.state === 'pending'
  if (!submit && !approve && !confirm) {
    return yield* missing()
  }
  const diff = yield* snapshot(row.change, reviewer ? [actor, reviewer] : [actor])
  if (!diff || digest(diff) !== digest(row.diff)) {
    return yield* advance(row, { state: 'invalid' })
  }
  if (submit) {
    return yield* advance(row, {
      state: 'review',
      reviewerId: decision.reviewerId,
      submittedAt: now,
    })
  }
  // 同事务内以旧状态领取，业务或审计失败一起回滚。外部读者只看得到带回执的终态。
  const auditIds: string[] = []
  const result: ProposalResult = yield* runChange(diff).pipe(
    Effect.provideService(CurrentActor, actor),
    Effect.provideService(CurrentAuditLogCollector, auditIds),
    withAuditActor(reviewer ?? actor),
  )
  if (!auditIds.length) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '受控操作缺少业务审计' })
  }
  return yield* advance(row, {
    state: approve ? 'approved' : 'confirmed',
    decidedAt: now,
    decidedBy: viewer,
    result,
    auditIds,
  })
})

export const reviewProposal = Effect.fn('proposals.review')(function* (
  id: string,
  input?: ProposalDecision,
) {
  const { actor: viewerActor, sessionId } = yield* trustedProposalSession()
  const viewer = viewerActor.id
  const db = yield* Database.DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const row = yield* readProposalRepo(id, viewer)
      if (!row) {
        return yield* missing()
      }
      if (
        row.revision !== revision ||
        !ProposedChangeSchema.validate(row.change) ||
        !ProposalDiffSchema.validate(row.diff) ||
        row.change.kind !== row.diff.kind ||
        binding(row) !== row.digest ||
        (row.result !== null && !ProposalResultSchema.validate(row.result))
      ) {
        return yield* conflict()
      }
      if (input && (input.id !== row.id || input.digest !== row.digest)) {
        return yield* conflict()
      }
      const reviewerId =
        row.reviewerId ??
        (input?.decision.action === 'submit' ? input.decision.reviewerId.toLowerCase() : null)
      if (reviewerId === row.actorId || (reviewerId && row.change.kind !== 'disable')) {
        return yield* missing()
      }
      if (row.change.kind === 'disable') {
        yield* lockDisableParticipants([
          row.actorId,
          ...row.change.ids,
          ...(reviewerId ? [reviewerId] : []),
        ])
      }
      const actor = yield* checkActor(row.actorId, row.change.kind, row.source).pipe(
        Effect.mapError((error) => (viewer === row.actorId ? error : participantError(error))),
      )
      if (authorityDigest(actor) !== row.authorityHash) {
        return yield* missing()
      }
      const reviewer =
        reviewerId && (viewer !== row.actorId || input?.decision.action === 'submit')
          ? yield* checkActor(reviewerId, row.change.kind, row.source, true).pipe(
              Effect.mapError((error) => (viewer === reviewerId ? error : participantError(error))),
            )
          : undefined
      if (row.change.kind === 'disable') {
        yield* previewDisable(row.change.ids, reviewer ? [actor, reviewer] : [actor])
      }
      // 首次鉴权和提案加锁之间可能发生退出。作出决定前按账号、会话的顺序锁内复核。
      if (
        input &&
        !(yield* (yield* SessionStoreService).hasActiveSession(sessionId, viewer, { lock: true }))
      ) {
        return yield* appError('UNAUTHORIZED')
      }
      // 保持原委托的共享锁直到决定提交，避免复核后又被撤销。
      if (row.source === 'external') {
        yield* checkDelegation(row.delegation, row.actorId, row.client, row.change.kind)
      }
      let current = row
      const expired =
        pending(row) && Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0
      if (input && pending(row)) {
        if (expired || input.version !== row.version) {
          if (!(
            row.state === 'review' &&
            input.decision.action === 'submit' &&
            input.version === row.version - 1 &&
            input.decision.reviewerId.toLowerCase() === row.reviewerId &&
            viewer === row.actorId &&
            !expired
          )) {
            return yield* conflict()
          }
        } else {
          current = yield* resolveDecision(row, actor, viewer, input, reviewer)
        }
      }
      const adapter = Option.getOrUndefined(yield* Effect.serviceOption(ProposalExports))
      const jobStatus =
        current.result?.kind === 'export' && adapter
          ? yield* adapter.status(current.result.id)
          : null
      return {
        id,
        source: current.source,
        client: current.client,
        actorId: actor.id,
        reviewerId: current.reviewerId,
        decidedBy: current.decidedBy,
        decidedAt: current.decidedAt?.toString() ?? null,
        expiresAt: current.expiresAt.toString(),
        version: current.version,
        digest: current.digest,
        state: expired ? 'expired' : current.state,
        diff: current.diff,
        result: current.result,
        jobStatus,
      } satisfies ProposalCard
    }),
  )
})
// module:ai
/** 与目标变更同一事务，和审批竞争同一行。保留已有的执行回执。 */
export const invalidateEmbeddedProposal = Effect.fnUntraced(function* (messageId: string) {
  if (!(yield* Database.CurrentTx)) {
    return yield* conflict()
  }
  const actor = yield* CurrentActor
  const linked = yield* byRetryKeyRepo(embeddedMessageKey(actor.id, messageId))
  if (linked && linked.actorId === actor.id && linked.source === 'embedded') {
    const current = yield* readProposalRepo(linked.id, actor.id)
    if (
      current &&
      pending(current) &&
      Temporal.Instant.compare(current.expiresAt, yield* currentInstant) > 0
    ) {
      yield* advance(current, { state: 'invalid' })
    }
  }
})

/** 客户端可能在收到交接编号前断线。原消息只用于查账，不创建提案或推进审批。 */
export const reconcileEmbeddedProposal = Effect.fn('proposals.reconcileEmbedded')(function* (
  messageId: string,
) {
  const actorId = yield* trustedActor()
  const row = yield* byRetryKeyRepo(embeddedMessageKey(actorId, messageId))
  if (!row || row.actorId !== actorId || row.source !== 'embedded') {
    return { status: 'unknown' as const }
  }
  const { id, state, version, jobStatus } = yield* reviewProposal(row.id)
  return { status: 'located' as const, id, state, version, jobStatus }
})

export { trustedProposalSession }

// 页面交接、核对与提交先锁定同一视图，再按用户、角色的既有顺序锁定参与人。
export const lockSelectionActor = Effect.fnUntraced(function* (ids: string[] = []) {
  if (!(yield* Database.CurrentTx)) {
    return yield* conflict()
  }
  const viewer = yield* CurrentActor
  if (ids.length) {
    yield* lockDisableParticipants([viewer.id, ...ids])
  }
  const actor = yield* checkActor(viewer.id, 'disable', 'embedded')
  if (authorityDigest(actor) !== authorityDigest(viewer)) {
    return yield* conflict()
  }
  return actor
})

export const readSelectionProposal = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  retryKey: string,
  request?: { reviewerId: string; ids: string[]; digest: string },
) {
  const row = yield* byRetryKeyRepo(retryKey)
  if (!row) {
    return null
  }
  if (
    row.actorId !== actor.id ||
    row.authorityHash !== authorityDigest(actor) ||
    row.change.kind !== 'disable' ||
    row.digest !== binding(row) ||
    (request &&
      (row.reviewerId !== request.reviewerId ||
        digest(row.change.ids) !== digest(request.ids) ||
        digest([retryKey, row.diff]) !== request.digest))
  ) {
    return yield* conflict()
  }
  return row.id
})

export const submitSelectionReview = Effect.fn('proposals.submitSelectionReview')(function* (
  actor: AuthenticatedUser,
  input: { retryKey: string; runId: string; ids: string[]; reviewerId: string; digest: string },
) {
  if (!(yield* Database.CurrentTx) || !newProposalsEnabled()) {
    return yield* unavailable()
  }
  if (actor.id === input.reviewerId) {
    return yield* missing()
  }
  const reviewer = yield* checkActor(input.reviewerId, 'disable', 'embedded', true).pipe(
    Effect.mapError(participantError),
  )
  const change = { kind: 'disable' as const, ids: input.ids }
  const diff = yield* snapshot(change, [actor, reviewer])
  if (!diff || digest([input.retryKey, diff]) !== input.digest) {
    return yield* conflict()
  }
  const now = yield* currentInstant
  const data = {
    actorId: actor.id,
    departmentId: actor.departmentId,
    authorityHash: authorityDigest(actor),
    source: 'embedded' as const,
    client: 'admin',
    callId: input.runId,
    delegation: null,
    retryKey: input.retryKey,
    change,
    diff,
    revision,
    expiresAt: now.add({ minutes: 60 }),
    state: 'review' as const,
    reviewerId: reviewer.id,
    submittedAt: now,
  }
  const row = yield* insertProposalRepo({ ...data, digest: binding(data) })
  if (!row) {
    return yield* conflict()
  }
  return row.id
})
// endmodule
