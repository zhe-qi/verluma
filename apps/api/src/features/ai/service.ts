import { createHash } from 'node:crypto'

import { Clock, Effect, Exit, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { workbench, saveWorkbench } from '#features/dashboard/service'
import { legacyWriteBlocked, describeAiTools, aiToolTokens } from '#http/ai-tools'
import { AiEnvService, type AiEnv } from '#infra/ai-env'
import { acquireAiStream } from '#infra/ai-quota'
import { AiService } from '#infra/ai.layer'
import { CurrentAuditLogCollector } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import {
  AiCapabilityRegistry,
  AI_TARGET_CHANGED_MESSAGE,
  authorizeAiPageRead,
} from '#shared/ai-capabilities'
import {
  type AiCreateFieldProjection,
  projectAiCreateCard,
  Unmasked,
} from '#shared/ai-field-projection'
import { AI_SKILL_READ_TOOL } from '#shared/ai-skills'
import { redactSnapshotValues } from '#shared/ai-snapshot-projection'
import { publicProposal } from '#shared/ai-write-proposal'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction, toAuthzPrincipalSlice } from '#shared/data-scope'
import { appError, type AppError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { canAccessRow, createRowAccessCheck, resolveDataScope } from '#shared/scope-plan'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  ALL_PERMISSIONS,
  isPermission,
  workbenchPermissions,
  workbenchCatalog,
  workbenchProps,
  AI_PAGE_READ_TOOL,
  type AiExecutionSnapshot,
  AiExecutionSnapshotSchema,
  type AiActionableToolError,
  AiActionableToolErrorSchema,
  type AiRouteContext,
  type AiChatRequestSchema,
  AiScopeSnapshotSchema,
  AiStoredToolPartSchema,
  AiWriteProposalSchema,
  AiRouteContextSchema,
  buildCursorPage,
  buildOffsetPage,
  type ListAiAuditConversationsInput,
  type ListAiAuditToolExecutionsInput,
  type ListAiConversationsInput,
  type ListAiMessagesInput,
  type Permission,
  type PredictAiMessageInput,
  type RenameAiConversationInput,
  UuidSchema,
} from '@verluma/contract'
import { CurrentWideEvent } from '@verluma/runtime'

import {
  type readLayout,
  type listComponents,
  editLayout,
  layoutIntent,
  layoutInstructions,
  type WorkbenchDraft,
} from './ai.logic.ts'
import { generatePrediction, predictionSchema, isPredictionAllowed } from './ai.service.ts'
import {
  AI_APPROVAL_TRANSITIONS,
  AI_SYSTEM_PROMPT,
  AI_TEXT_PROMPT,
  AI_SNAPSHOT_PROJECTION_VERSION,
  buildRuntimeContextData,
  canAccessExecutionSnapshot,
  canShowAuditMessage,
  hasAuditProposalReadScope,
  hasAuditReadPayloadScope,
  isScopeSubsumedBy,
  predictionMessages,
  projectReplayHistory,
  canonicalRedactFieldsString,
  toScopeSnapshot,
  buildModelContextWindow,
  makeAiUserContext,
  redactAiFields,
  summarizeAiToolProjection,
  type AiJson,
  type AiReplayDecision,
  canonicalProjection,
  currentToolCard,
  groupAuditLogIds,
  HIDDEN_HISTORY,
  messageExecutionIds,
  parseMessageCursor,
  replayMessage,
  toAuditConversation,
  toAuditExecution,
  toAuditMessage,
  toConversation,
} from './logic.ts'
import {
  attachWorkbenchReceiptRepo,
  archiveAiConversationRepo,
  recordFailedToolRepo,
  completeApprovalRepo,
  decideApprovalRepo,
  deleteExpiredAiBatchRepo,
  findApprovalRepo,
  finishAiTurnRepo,
  insertPendingApprovalRepo,
  insertToolExecutionRepo,
  lockActiveConversationRepo,
  startAiTurnRepo,
  startAiContinuationRepo,
  findConversationRepo,
  listAuditExecutionClosureRepo,
  listAuditExecutionsRepo,
  listAuditLogLinksRepo,
  listAuditMessageExecutionsRepo,
  listConversationsRepo,
  listMessagesRepo,
  listPendingApprovalsRepo,
  listReplayExecutionsRepo,
  removeConversationRepo,
  renameConversationRepo,
} from './repo.ts'

const JsonSchema = z.json()
type Json = z.output<typeof JsonSchema>
type ToolExecution = ReplayEntry['execution']

function actionableReadFailure(error: AiActionableToolError, permission: Permission) {
  const options = { cause: error, message: error.message }
  return match(error.code)
    .with('AMBIGUOUS_MATCH', 'INVALID_INPUT', () =>
      appError('VALIDATION_ERROR', undefined, options),
    )
    .with('NOT_FOUND', () => appError('NOT_FOUND', { resource: '工具查询目标' }, options))
    .with('PERMISSION_DENIED', () => appError('FORBIDDEN', { action: permission }, options))
    .with('CONFLICT', () => appError('CONFLICT', { resource: '工具查询目标' }, options))
    .with('IMMUTABLE_RESOURCE', () =>
      appError('IMMUTABLE_RESOURCE', { resource: '工具查询目标', operation: '修改' }, options),
    )
    .with('UNAVAILABLE', () => appError('INTERNAL_SERVER_ERROR', undefined, options))
    .exhaustive()
}

export function digestAiModelProjection(value: Json): string {
  return createHash('sha256').update(canonicalProjection(value)).digest('hex')
}

type ReplayEntry = Effect.Success<ReturnType<typeof listReplayExecutionsRepo>>[number]

function projectCreateExecution(
  projection: AiCreateFieldProjection,
  execution: ToolExecution,
  fields: ReadonlySet<string>,
) {
  if (
    execution.snapshotJson?.fieldProjection?.version !== projection.version ||
    execution.proposalJson?.kind !== 'create'
  ) {
    return null
  }
  const card = projectAiCreateCard(
    projection,
    Unmasked.from(execution.snapshotJson.cardArgs),
    fields,
  )
  if (!card) {
    return null
  }
  const result =
    execution.executionStatus === 'succeeded'
      ? Unmasked.from(execution.resultSummary).project(projection.result)
      : null
  return { ...card, result: redactAiFields(result, fields) }
}

const emptyReplayStats = () => ({
  total: 0,
  visible: 0,
  hidden: 0,
  permDenied: 0,
  scopeShrunk: 0,
  redactMismatch: 0,
})

// HTTP 共享上下文保留完整 Layer；缺失部署策略时拒绝回放，避免降级为无脱敏。
const currentAiEnv = Effect.gen(function* () {
  const env = yield* Effect.serviceOption(AiEnvService)
  if (Option.isNone(env)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '缺少 AI 外发策略配置' })
  }
  return env.value
})

function redactHash(fields: ReadonlySet<string>) {
  return createHash('sha256').update(canonicalRedactFieldsString(fields)).digest('hex')
}

export const allowedActions = Effect.fnUntraced(function* (
  actor: AuthenticatedUser,
  permissions: readonly Permission[],
) {
  const authz = yield* AuthzService
  return new Set(
    yield* authz.evaluateAllowedActions(toAuthzPrincipalSlice(actor), GLOBAL_RESOURCE, [
      ...new Set(permissions),
    ]),
  )
})

const snapshotReads = z.object({
  requiredReadPermissions: AiExecutionSnapshotSchema.shape.requiredReadPermissions,
})

// 历史快照保留当时读取的完整边界。审计权限只决定流水可见性，载荷须叠加业务读权。
function replayScope(
  actor: AuthenticatedUser,
  execution: Pick<ToolExecution, 'snapshotJson' | 'actorId' | 'departmentId'>,
  audit: boolean,
  extraReads: readonly Permission[],
) {
  const frozen = snapshotReads.safeParse(execution.snapshotJson).data
  if (!frozen) {
    return { kind: 'NONE' } as const
  }
  const reads = [...new Set([...frozen.requiredReadPermissions, ...extraReads])]
  if (audit) {
    reads.push('ai:audit:read')
    // 快照里的「本人」是当时的执行人，不能替换成审计员本人。
    if (
      !canAccessRow(actor, reads, {
        ownerId: execution.actorId,
        departmentId: execution.departmentId,
      })
    ) {
      return { kind: 'NONE' } as const
    }
  }
  return toScopeSnapshot(resolveDataScope(actor, reads))
}

// 列表可能只有部分成员显示了角色。逐条核对快照中实际展示绑定的记录，
// 不要求角色读范围覆盖整份用户查询。旧投影缺少归属时不能凭空补齐。
function canReplayBindings(
  actor: AuthenticatedUser,
  allowed: ReadonlySet<Permission>,
  row: ToolExecution,
  audit: boolean,
) {
  if (row.toolName !== 'queryUsers' && row.toolName !== 'getUserDetail') {
    return true
  }
  const canRead = createRowAccessCheck(actor, audit ? ['role:read', 'ai:audit:read'] : 'role:read')
  function visible(value: unknown): boolean {
    if (!value || typeof value !== 'object') {
      return true
    }
    if ('items' in value && Array.isArray(value.items)) {
      return value.items.every(visible)
    }
    if (
      ('roleIds' in value && Array.isArray(value.roleIds) && value.roleIds.length > 0) ||
      ('roleCodes' in value && Array.isArray(value.roleCodes) && value.roleCodes.length > 0)
    ) {
      return (
        allowed.has('role:read') &&
        canRead({
          ownerId: 'id' in value && typeof value.id === 'string' ? value.id : null,
          departmentId:
            'departmentId' in value && typeof value.departmentId === 'string'
              ? value.departmentId
              : null,
        })
      )
    }
    return true
  }
  return visible(row.snapshotJson?.cardResult) && visible(row.snapshotJson?.modelOutput)
}

/** 旧版工具没保存实际采用的筛选项，须逐项确认所有可能用到的权限仍覆盖当时范围。 */
function filterAccess(
  actor: AuthenticatedUser,
  allowed: ReadonlySet<Permission>,
  execution: ToolExecution,
  audit: boolean,
) {
  return {
    has(permission: Permission) {
      const captured = AiScopeSnapshotSchema.safeParse(execution.scopeSnapshot).data
      return (
        !!captured &&
        allowed.has(permission) &&
        isScopeSubsumedBy(captured, replayScope(actor, execution, audit, [permission]))
      )
    },
  }
}

const replayExecutionEntries = Effect.fnUntraced(function* (
  entries: readonly ReplayEntry[],
  policy: { modelId: string; egressPolicyId: string },
  requestedIds: readonly string[],
  mode:
    | { readonly kind: 'personal' }
    | {
        readonly kind: 'audit'
        readonly allowed: ReadonlySet<Permission>
        readonly canRead: (row: { departmentId: string | null; ownerId: string | null }) => boolean
      },
  turnEnv?: AiEnv,
) {
  const actor = yield* CurrentActor
  const registry = yield* AiCapabilityRegistry
  const conversationId = entries[0]?.execution.conversationId
  const byId = new Map(entries.map((entry) => [entry.execution.id, entry]))
  const dependencies = (entry: ReplayEntry) =>
    entry.execution.riskTier === 'write' ? (entry.sourceExecutionIds ?? []) : []
  const missing = [...new Set(entries.flatMap(dependencies).filter((id) => !byId.has(id)))]
  if (conversationId && missing.length) {
    const closure =
      mode.kind === 'audit'
        ? yield* listAuditExecutionClosureRepo(conversationId, missing)
        : yield* listReplayExecutionsRepo(conversationId, actor.id, missing, true)
    for (const entry of closure) {
      byId.set(entry.execution.id, entry)
    }
  }
  const allEntries = [...byId.values()]
  const decisions = new Map<string, AiReplayDecision>()
  const replayStats = emptyReplayStats()
  replayStats.total = new Set([
    ...byId.keys(),
    ...requestedIds,
    ...allEntries.flatMap(dependencies),
  ]).size
  if (!allEntries.length) {
    replayStats.hidden = replayStats.total
    return { decisions, replayStats, hiddenSources: replayStats.total }
  }
  const env = turnEnv ?? (yield* currentAiEnv)
  const configuredPolicy = env.aiModels.find((model) => model.id === policy.modelId)?.egressPolicyId
  const fields = new Set(env.aiRedactFields)
  const currentRedactFieldsHash = redactHash(fields)
  const allowed =
    mode.kind === 'audit' ? mode.allowed : yield* allowedActions(actor, ALL_PERMISSIONS)
  const visibleTargets = new Map<string, ReadonlySet<string>>()
  if (mode.kind === 'audit') {
    const writeEntries = allEntries.flatMap(({ execution }) => {
      if (
        execution.riskTier !== 'write' ||
        execution.proposalJson?.kind !== 'update' ||
        !mode.canRead({ departmentId: execution.departmentId, ownerId: execution.actorId })
      ) {
        return []
      }
      const writeTool = registry.getWriteTool(execution.toolName)
      return writeTool?.filterVisibleAuditTargetIds
        ? [{ tool: writeTool, targetId: execution.proposalJson.target.resourceId }]
        : []
    })
    for (const [tool, toolEntries] of Map.groupBy(writeEntries, ({ tool }) => tool)) {
      const targetIds = [...new Set(toolEntries.map(({ targetId }) => targetId))]
      if (targetIds.length && tool.filterVisibleAuditTargetIds) {
        visibleTargets.set(
          tool.name,
          yield* tool.filterVisibleAuditTargetIds(
            targetIds,
            resolveDataScope(actor, ['ai:audit:read', tool.readPermission]),
          ),
        )
      }
    }
  }
  const pending = new Map<string, { decision: AiReplayDecision; sources: string[] }>()
  for (const { execution, sourceExecutionIds, sourceMessageId } of allEntries) {
    if (
      mode.kind === 'audit' &&
      !mode.canRead({ departmentId: execution.departmentId, ownerId: execution.actorId })
    ) {
      continue
    }
    const write = execution.riskTier === 'write'
    const writeTool = write ? registry.getWriteTool(execution.toolName) : undefined
    const isCandidateSource =
      !write &&
      execution.executionStatus === 'failed' &&
      execution.errorCode === 'AMBIGUOUS_MATCH' &&
      execution.snapshotJson !== null
    if (
      configuredPolicy !== policy.egressPolicyId ||
      sourceMessageId === null ||
      (write && (!writeTool || sourceExecutionIds === null)) ||
      (!write && execution.executionStatus !== 'succeeded' && !isCandidateSource)
    ) {
      continue
    }
    const readPermissions = writeTool
      ? registry.writeToolReadPermissions(writeTool.name, execution.argsJson)
      : []
    if (writeTool) {
      const parsedProposal = AiWriteProposalSchema.safeParse(execution.proposalJson)
      const targetVisible =
        mode.kind !== 'audit' ||
        !parsedProposal.success ||
        parsedProposal.data.kind !== 'update' ||
        !writeTool.filterVisibleAuditTargetIds ||
        visibleTargets.get(writeTool.name)?.has(parsedProposal.data.target.resourceId) === true
      if (
        !parsedProposal.success ||
        readPermissions === null ||
        !readPermissions.every((permission) => allowed.has(permission)) ||
        !targetVisible
      ) {
        continue
      }
    }
    if (
      !write &&
      (!canReplayBindings(actor, allowed, execution, mode.kind === 'audit') ||
        registry
          .getReadTool(execution.toolName)
          ?.canReplayFilters?.(
            execution.argsJson,
            filterAccess(actor, allowed, execution, mode.kind === 'audit'),
          ) === false)
    ) {
      replayStats.permDenied++
      continue
    }
    const gate = canAccessExecutionSnapshot({
      actorId: mode.kind === 'audit' ? execution.actorId : actor.id,
      actorDepartmentId: mode.kind === 'audit' ? execution.departmentId : actor.departmentId,
      executionActorId: execution.actorId,
      executionDepartmentId: execution.departmentId,
      currentScope: replayScope(actor, execution, mode.kind === 'audit', readPermissions ?? []),
      capturedScope: execution.scopeSnapshot,
      snapshot: execution.snapshotJson,
      allowedPermissions: allowed,
      currentRedactFields: fields,
      currentRedactFieldsHash,
      currentEgressPolicyId: configuredPolicy,
    })
    match(gate.status)
      .with('denied', () => {
        if (gate.reason === 'permission_denied') {
          replayStats.permDenied++
        }
        if (gate.reason === 'scope_shrunk') {
          replayStats.scopeShrunk++
        }
      })
      .with('redacted_tightened', () => {
        replayStats.redactMismatch++
      })
      .with('allowed', () => undefined)
      .exhaustive()
    // 停用或更新后的旧技能正文不再进入聊天历史或模型上下文。
    if (
      gate.status === 'denied' ||
      (execution.toolName === AI_SKILL_READ_TOOL &&
        !registry.isCurrentSkill(gate.modelOutput, allowed))
    ) {
      continue
    }
    const projection = writeTool?.createFieldProjection
    // 歧义候选只留错误码凭证，不套用成功查询的行字段。
    const restored =
      write || execution.executionStatus !== 'succeeded'
        ? undefined
        : registry
            .getReadTool(execution.toolName)
            ?.reprojectStoredResult?.(gate.cardResult, fields, gate.modelOutput)
    const projectedCard = projection ? projectCreateExecution(projection, execution, fields) : null
    if (projection && !projectedCard) {
      continue
    }
    const proposal =
      projectedCard?.proposal ??
      (writeTool && execution.proposalJson
        ? publicProposal(execution, fields, !gate.proseAllowed, writeTool.proposalSpec)
        : null)
    // 提案快照在发卡后不可变；终态回执由成功事务单独落库，受同一权限凭证保护。
    const cardResult = projectedCard
      ? projectedCard.result
      : write && execution.executionStatus === 'succeeded'
        ? redactAiFields(execution.resultSummary, fields)
        : restored
          ? restored.cardResult
          : gate.cardResult
    const modelArgs = projection
      ? Unmasked.from(gate.modelArgs).project(projection.modelArgs)
      : gate.modelArgs
    const modelOutput = projection ? null : restored ? restored.modelOutput : gate.modelOutput
    const sourceMatches =
      gate.proseAllowed &&
      // 旧回答可能复述原始结果，重裁后只能展示安全卡片，禁止复用回答及衍生提案。
      (!restored ||
        (canonicalProjection(restored.cardResult) === canonicalProjection(gate.cardResult) &&
          canonicalProjection(modelOutput) === canonicalProjection(gate.modelOutput))) &&
      (!projection ||
        (modelArgs !== null &&
          canonicalProjection(modelArgs) === canonicalProjection(gate.modelArgs) &&
          gate.modelOutput === null &&
          gate.cardResult === null &&
          canonicalProjection(projectedCard?.args ?? null) === canonicalProjection(gate.cardArgs) &&
          execution.snapshotJson?.fieldProjection?.modelDigest ===
            digestAiModelProjection({ input: modelArgs, output: null })))
    const decision = {
      card: currentToolCard(execution, projectedCard?.args ?? gate.cardArgs, cardResult, {
        proposal: proposal ?? undefined,
        changeSummary: writeTool?.description,
      }),
      requiresSourceProof: true,
      sourceMatches,
      hasFieldProjection: Boolean(projection),
      model: modelOutput,
      modelArgs,
    }
    if (write && sourceExecutionIds) {
      pending.set(execution.id, { decision, sources: sourceExecutionIds })
    } else {
      decisions.set(execution.id, decision)
    }
  }
  // 从已验证叶子向上解锁，缺失来源和环都无法得到凭证。
  while (pending.size) {
    const before = pending.size
    for (const [id, { decision, sources }] of pending) {
      if (sourcesMatch(sources, decisions)) {
        decisions.set(id, decision)
        pending.delete(id)
      }
    }
    if (before === pending.size) {
      break
    }
  }
  replayStats.visible = decisions.size
  replayStats.hidden = replayStats.total - decisions.size
  const hiddenSources =
    replayStats.total - [...decisions.values()].filter((d) => d.sourceMatches).length
  return { decisions, replayStats, hiddenSources }
})

const replayExecutions = (
  entries: readonly ReplayEntry[],
  policy: { modelId: string; egressPolicyId: string },
  requestedIds: readonly string[] = [],
  turnEnv?: AiEnv,
) => replayExecutionEntries(entries, policy, requestedIds, { kind: 'personal' }, turnEnv)

function sourcesMatch(
  sourceIds: readonly string[] | null,
  decisions: ReadonlyMap<string, { sourceMatches: boolean }>,
) {
  return sourceIds !== null && sourceIds.every((id) => decisions.get(id)?.sourceMatches)
}

const requireApprovalSources = Effect.fnUntraced(function* (
  entry: ReplayEntry,
  policy: { modelId: string; egressPolicyId: string },
) {
  const { execution, sourceExecutionIds } = entry
  const sources = yield* listReplayExecutionsRepo(
    execution.conversationId,
    execution.actorId,
    sourceExecutionIds ?? [],
  )
  if (
    entry.sourceMessageId === null ||
    !sourcesMatch(sourceExecutionIds, (yield* replayExecutions(sources, policy)).decisions)
  ) {
    return yield* appError(
      'FORBIDDEN',
      { action: 'ai:mutate' },
      {
        message: '无法核验审批参数所引用的来源',
      },
    )
  }
})

export const listModels = Effect.fn('ai.listModels')(function* () {
  yield* CurrentActor
  const ai = yield* AiService
  return ai.listPublicModels()
})

export const listConversations = Effect.fn('ai.listConversations')(function* (
  input: ListAiConversationsInput,
) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listConversationsRepo(input, { userId: actor.id })
  return buildOffsetPage({
    items: rows.map(toConversation),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getConversation = Effect.fn('ai.getConversation')(function* (
  id: string,
  approvalExecutionIds: readonly string[] = [],
) {
  const actor = yield* CurrentActor
  const conversation = yield* findConversationRepo(id, { userId: actor.id })
  if (!conversation) {
    return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
  }
  const pending =
    conversation.status === 'active' && conversation.departmentId === actor.departmentId
      ? yield* listPendingApprovalsRepo(id, actor.id)
      : []
  const pendingIds = new Set(pending.map(({ execution }) => execution.id))
  const outcomes = (yield* listReplayExecutionsRepo(id, actor.id, approvalExecutionIds)).filter(
    ({ execution }) => execution.riskTier === 'write' && !pendingIds.has(execution.id),
  )
  const { decisions: visible } = yield* replayExecutions([...pending, ...outcomes], conversation)
  return {
    ...toConversation(conversation),
    pendingApprovals: pending.map(
      ({ execution }) => visible.get(execution.id)?.card ?? HIDDEN_HISTORY,
    ),
    approvalOutcomes: outcomes.flatMap(({ execution }) => {
      const card = visible.get(execution.id)?.card
      return card
        ? [
            {
              executionId: card.executionId,
              executionStatus: card.executionStatus,
              toolName: card.toolName,
            },
          ]
        : []
    }),
  }
})

const messagePage = Effect.fnUntraced(function* (input: ListAiMessagesInput) {
  const before = yield* match(parseMessageCursor(input.cursor, input.id))
    .with({ kind: 'none' }, () => Effect.succeed(null))
    .with({ kind: 'invalid' }, () => appError('INVALID_CURSOR'))
    .with({ kind: 'decoded' }, ({ sequence }) => Effect.succeed(sequence))
    .exhaustive()
  const rows = yield* listMessagesRepo(input, before)
  return buildCursorPage(rows, input.limit, ({ sequence }) => ({
    sortByVal: sequence,
    id: input.id,
  }))
})

export const listMessages = Effect.fn('ai.listMessages')(function* (input: ListAiMessagesInput) {
  const actor = yield* CurrentActor
  const conversation = yield* findConversationRepo(input.id, { userId: actor.id })
  if (!conversation) {
    return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
  }

  const page = yield* messagePage(input)
  const ids = [...new Set(page.items.flatMap(messageExecutionIds))]
  const entries = yield* listReplayExecutionsRepo(input.id, actor.id, ids)
  const { decisions } = yield* replayExecutions(entries, conversation, ids)
  return { ...page, items: page.items.map((message) => replayMessage(message, decisions)) }
})

export const renameConversation = Effect.fn('ai.renameConversation')(function* (
  input: RenameAiConversationInput,
) {
  const actor = yield* CurrentActor
  const conversation = yield* renameConversationRepo(input, actor.id)
  if (!conversation) {
    return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
  }
  return toConversation(conversation)
})

export const removeConversation = Effect.fn('ai.removeConversation')(function* (id: string) {
  const actor = yield* CurrentActor
  const removed = yield* removeConversationRepo(id, actor.id)
  if (!removed) {
    return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
  }
  return { id: removed.id, deleted: true as const }
})

export const listAuditConversations = Effect.fn('ai.listAuditConversations')(function* (
  input: ListAiAuditConversationsInput,
) {
  const actor = yield* CurrentActor
  const { rows, total } = yield* listConversationsRepo(input, {
    scope: resolveDataScope(actor, 'ai:audit:read'),
    filters: input,
  })
  return buildOffsetPage({
    items: rows.map(toAuditConversation),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const listAuditMessages = Effect.fn('ai.listAuditMessages')(function* (
  input: ListAiMessagesInput,
) {
  const actor = yield* CurrentActor
  const allowed = yield* allowedActions(actor, ALL_PERMISSIONS)
  if (!allowed.has('ai:audit:read')) {
    return yield* appError('FORBIDDEN', { action: 'ai:audit:read' })
  }
  const scope = resolveDataScope(actor, 'ai:audit:read')
  const conversation = yield* findConversationRepo(input.id, { scope })
  if (!conversation) {
    return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
  }
  const page = yield* messagePage(input)
  const canRead = createRowAccessCheck(actor, 'ai:audit:read')
  const visible = page.items.filter(({ departmentId }) =>
    canRead({ departmentId, ownerId: conversation.userId }),
  )
  const visibleIds = new Set(visible.map(({ id }) => id))
  const ids = [...new Set(visible.flatMap(messageExecutionIds))]
  const entries = yield* listAuditMessageExecutionsRepo(input.id, [...visibleIds], ids)
  const { decisions } = yield* replayExecutionEntries(entries, conversation, ids, {
    kind: 'audit',
    allowed,
    canRead,
  })
  const visibleExecutionIds = [...decisions.values()]
    .filter((decision) => decision.sourceMatches)
    .map((decision) => decision.card.executionId)
  const linkedIds = groupAuditLogIds(yield* listAuditLogLinksRepo(visibleExecutionIds))
  const executionsByMessage = Map.groupBy(entries, ({ execution }) => execution.messageId)

  return {
    ...page,
    items: page.items.map((message) => {
      const { id, sequence } = message
      const attached = executionsByMessage.get(id) ?? []
      if (
        !visibleIds.has(id) ||
        !canShowAuditMessage(
          message,
          attached.map(({ execution }) => execution),
          decisions,
          canRead,
        )
      ) {
        return { id, sequence, ...HIDDEN_HISTORY }
      }

      const auditLogIds = [
        ...new Set(attached.flatMap(({ execution }) => linkedIds.get(execution.id) ?? [])),
      ]
      return {
        ...toAuditMessage(message),
        parts: message.parts.map((part) => {
          const ref = AiStoredToolPartSchema.safeParse(part).data
          return ref && decisions.get(ref.executionId)?.hasFieldProjection ? ref : part
        }),
        visibility: 'visible' as const,
        auditLogIds,
      }
    }),
  }
})

export const listAuditToolExecutions = Effect.fn('ai.listAuditToolExecutions')(function* (
  input: ListAiAuditToolExecutionsInput,
) {
  const actor = yield* CurrentActor
  const allowed = yield* allowedActions(actor, ALL_PERMISSIONS)
  if (!allowed.has('ai:audit:read')) {
    return yield* appError('FORBIDDEN', { action: 'ai:audit:read' })
  }
  const registry = yield* AiCapabilityRegistry
  const scope = resolveDataScope(actor, 'ai:audit:read')
  if (input.auditLogId) {
    yield* registry.verifyAuditLogAccess(input.auditLogId)
  }
  if (input.conversationId) {
    const conversation = yield* findConversationRepo(input.conversationId, { scope })
    if (!conversation) {
      return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
    }
  }
  const canRead = createRowAccessCheck(actor, 'ai:audit:read')
  const { rows, total } = yield* listAuditExecutionsRepo(input, scope)
  const visibleIds = new Set(
    rows
      .filter(({ departmentId, actorId }) => canRead({ departmentId, ownerId: actorId }))
      .map(({ id }) => id),
  )
  const linkedIds = groupAuditLogIds(yield* listAuditLogLinksRepo([...visibleIds]))
  const env = yield* currentAiEnv
  const fields = new Set(env.aiRedactFields)
  const fieldHash = redactHash(fields)
  // 只读流水的参数与结果等同业务数据：审计员的业务读权或数据范围被收回后必须整块隐去。
  const readVisibleIds = new Set(
    rows
      .filter(
        (row) =>
          visibleIds.has(row.id) &&
          hasAuditReadPayloadScope(row, allowed, replayScope(actor, row, true, [])) &&
          canReplayBindings(actor, allowed, row, true) &&
          registry
            .getReadTool(row.toolName)
            ?.canReplayFilters?.(row.argsJson, filterAccess(actor, allowed, row, true)) !== false &&
          (row.toolName !== AI_SKILL_READ_TOOL ||
            registry.isCurrentSkill(row.resultSummary, allowed)),
      )
      .map(({ id }) => id),
  )
  const eligible = rows.flatMap((row) => {
    if (!visibleIds.has(row.id)) {
      return []
    }
    const tool = registry.getWriteTool(row.toolName)
    const reads = tool && registry.writeToolReadPermissions(tool.name, row.argsJson)
    return tool &&
      reads &&
      hasAuditProposalReadScope(row, allowed, replayScope(actor, row, true, reads), reads)
      ? [{ row, tool }]
      : []
  })
  const visibleTargets = new Map<string, ReadonlySet<string>>()
  for (const [tool, entries] of Map.groupBy(eligible, ({ tool }) => tool)) {
    if (!tool.filterVisibleAuditTargetIds) {
      continue
    }
    const ids = [
      ...new Set(
        entries.flatMap(({ row }) =>
          row.proposalJson?.kind === 'update' ? [row.proposalJson.target.resourceId] : [],
        ),
      ),
    ]
    if (ids.length) {
      visibleTargets.set(
        tool.name,
        yield* tool.filterVisibleAuditTargetIds(
          ids,
          resolveDataScope(actor, ['ai:audit:read', tool.readPermission]),
        ),
      )
    }
  }
  const publicWrites = new Map(
    eligible.flatMap(({ row, tool }) => {
      const p = row.proposalJson
      const targetVisible =
        p?.kind !== 'update' ||
        !tool.filterVisibleAuditTargetIds ||
        visibleTargets.get(tool.name)?.has(p.target.resourceId)
      if (!targetVisible) {
        return []
      }
      if (tool.createFieldProjection) {
        const projected = projectCreateExecution(tool.createFieldProjection, row, fields)
        return projected ? [[row.id, projected] as const] : []
      }
      const proposal = publicProposal(
        row,
        fields,
        row.snapshotJson?.redactFieldsHash !== fieldHash,
        tool.proposalSpec,
      )
      return proposal
        ? [
            [
              row.id,
              {
                proposal,
                args: redactAiFields(row.snapshotJson?.cardArgs ?? null, fields),
                result: redactAiFields(row.resultSummary, fields),
              },
            ] as const,
          ]
        : []
    }),
  )
  return buildOffsetPage({
    items: rows.map((execution) => {
      if (!visibleIds.has(execution.id)) {
        return HIDDEN_HISTORY
      }
      // 欠权时读工具的完整业务投影与写工具的结果回执都不得出现在审计响应中。
      const readVisible = readVisibleIds.has(execution.id)
      const publicWrite = publicWrites.get(execution.id)
      const restored =
        readVisible && execution.executionStatus === 'succeeded'
          ? registry
              .getReadTool(execution.toolName)
              ?.reprojectStoredResult?.(
                execution.snapshotJson?.cardResult ?? null,
                fields,
                execution.snapshotJson?.modelOutput,
              )
          : undefined
      const summary = restored
        ? summarizeAiToolProjection(restored.modelOutput)
        : execution.resultSummary
      return {
        ...toAuditExecution(execution),
        ...(execution.riskTier === 'write'
          ? {
              proposal: publicWrite?.proposal ?? null,
              argsJson: publicWrite?.args ?? null,
              resultSummary: publicWrite?.result ?? null,
            }
          : {
              argsJson: readVisible ? redactAiFields(execution.argsJson, fields) : null,
              resultSummary: readVisible ? redactAiFields(summary, fields) : null,
            }),
        visibility: 'visible' as const,
        auditLogIds: linkedIds.get(execution.id) ?? [],
      }
    }),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

type ChatRequest = z.output<typeof AiChatRequestSchema>
type TurnResult = Parameters<typeof finishAiTurnRepo>[2]
const invalidChat = (message: string) => appError('VALIDATION_ERROR', undefined, { message })
const conflictChat = (message: string) => appError('CONFLICT', { resource: 'AI 会话' }, { message })

function aiAuthority(user: AuthenticatedUser) {
  return canonicalProjection({
    isSuperAdmin: user.isSuperAdmin,
    subtreeDepartmentIds: [...(user.subtreeDepartmentIds ?? [])].sort(),
    roles: user.roles
      .map(({ id, code, permissions, dataScope, customDepartmentIds, scopeOverrides }) =>
        canonicalProjection({
          id,
          code,
          permissions: [...permissions].sort(),
          dataScope,
          customDepartmentIds: [...customDepartmentIds].sort(),
          scopeOverrides: scopeOverrides
            .map((entry) =>
              canonicalProjection({
                ...entry,
                customDepartmentIds: [...entry.customDepartmentIds].sort(),
              }),
            )
            .sort(),
        }),
      )
      .sort(),
  })
}

const hasActiveSession = Effect.fnUntraced(function* (
  sessionId: string,
  userId: string,
  options?: { readonly lock: true },
) {
  if (!UuidSchema.safeParse(sessionId).success) {
    return false
  }
  const sessionStore = yield* Effect.serviceOption(SessionStoreService)
  if (Option.isNone(sessionStore)) {
    return false
  }
  return yield* sessionStore.value.hasActiveSession(sessionId, userId, options)
})

export const verifyAiSessionActive = Effect.fn('ai.verifySessionActive')(function* () {
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  if (!request?.sessionId) {
    return false
  }
  return yield* hasActiveSession(request.sessionId, actor.id)
})

export function withCurrentAiAuthority<A, E, R>(
  program: Effect.Effect<A, E, R>,
  mode: 'request' | 'approval' = 'request',
) {
  return Effect.gen(function* () {
    const initial = yield* CurrentActor
    const request = yield* CurrentRequestContext
    if (!request?.sessionId) {
      return yield* appError('UNAUTHORIZED')
    }
    let current: AuthenticatedUser
    if (mode === 'approval') {
      // 与撤销路径统一先锁账号，再锁会话，直至审批结果与业务写入一起提交。
      current = yield* lockApprovalBusinessActor(initial.id, 'ai:use')
      if (!(yield* hasActiveSession(request.sessionId, initial.id, { lock: true }))) {
        return yield* appError('UNAUTHORIZED')
      }
    } else {
      if (!(yield* hasActiveSession(request.sessionId, initial.id))) {
        return yield* appError('UNAUTHORIZED')
      }
      const user = yield* loadPrincipalFromDb(initial.id, true)
      if (user?.mustChangePassword) {
        return yield* appError('PASSWORD_CHANGE_REQUIRED')
      }
      current = yield* authorizeAction('ai:use').pipe(
        Effect.provideService(CurrentRequestContext, { ...request, user }),
      )
    }
    // 已经交给模型的上下文绑定本轮权限。权限变化后终止本轮，防止再次传输旧数据。
    if (
      initial.departmentId !== current.departmentId ||
      aiAuthority(initial) !== aiAuthority(current)
    ) {
      return yield* appError(
        'FORBIDDEN',
        { action: 'ai:use' },
        {
          message: '当前权限已变更，请重新发起对话',
        },
      )
    }
    return yield* program.pipe(
      Effect.provideService(CurrentActor, current),
      Effect.provideService(CurrentRequestContext, { ...request, user: current }),
    )
  })
}

const acquirePreparedStream = (actorId: string, env: AiEnv, estimatedTokens: number) =>
  Effect.acquireRelease(
    acquireAiStream(actorId, env.AI_STREAM_TIMEOUT_MS, env.AI_DAILY_TOKEN_BUDGET, estimatedTokens),
    (quota, exit) =>
      Exit.isFailure(exit)
        ? quota.release().pipe(Effect.catch(() => Effect.logWarning('无法释放 AI 会话配额')))
        : Effect.void,
  )

const loadReplay = Effect.fnUntraced(function* (
  conversationId: string,
  env: AiEnv,
  model: { id: string; egressPolicyId: string },
  additionalSourceIds: readonly string[],
  limit: number,
) {
  const actor = yield* CurrentActor
  const rows = yield* listMessagesRepo({ id: conversationId, limit }, null)
  const ids = [...new Set([...additionalSourceIds, ...rows.flatMap(messageExecutionIds)])]
  const entries = yield* listReplayExecutionsRepo(conversationId, actor.id, ids)
  const { decisions, replayStats, hiddenSources } = yield* replayExecutions(
    entries,
    { modelId: model.id, egressPolicyId: model.egressPolicyId },
    ids,
    env,
  )
  return { rows, decisions, replayStats, hiddenSources }
})

const loadChatHistory = Effect.fnUntraced(function* (
  conversationId: string,
  env: AiEnv,
  model: { id: string; egressPolicyId: string },
  additionalSourceIds: readonly string[] = [],
) {
  const actor = yield* CurrentActor
  const { rows, decisions, replayStats, hiddenSources } = yield* loadReplay(
    conversationId,
    env,
    model,
    additionalSourceIds,
    env.AI_CONTEXT_MAX_MESSAGES,
  )
  return {
    history: projectReplayHistory(rows, actor.departmentId, decisions),
    replayStats,
    hiddenSources,
    decisions,
  }
})

const predictLatest = Effect.fnUntraced(function* (input: PredictAiMessageInput) {
  const actor = yield* CurrentActor
  const env = yield* currentAiEnv
  const ai = yield* AiService
  const model = env.AI_PREDICTION_MODEL && ai.resolveModel(env.AI_PREDICTION_MODEL)
  if (!model) {
    return null
  }
  const conversation = yield* findConversationRepo(input.conversationId, { userId: actor.id })
  if (
    !conversation ||
    conversation.status !== 'active' ||
    conversation.departmentId !== actor.departmentId ||
    conversation.egressPolicyId !== model.egressPolicyId ||
    ai.resolveModel(conversation.modelId)?.egressPolicyId !== model.egressPolicyId
  ) {
    return null
  }
  // 仓储额外读取一行作游标探测，最多取三轮。回放校验和正文投影与主对话一致。
  const { rows, decisions } = yield* loadReplay(
    conversation.id,
    env,
    model,
    [],
    Math.min(6, env.AI_CONTEXT_MAX_MESSAGES) - 1,
  )
  const latest = rows[0]
  if (latest?.id !== input.messageId) {
    return null
  }
  const messages = predictionMessages(rows, actor.departmentId, decisions)
  if (!messages.length) {
    return null
  }
  const registry = yield* AiCapabilityRegistry
  const allowed = yield* allowedActions(actor, ALL_PERMISSIONS)
  const page = input.routeContext && registry.getPage(input.routeContext.pathname)
  const reads = ai.resolveModel(conversation.modelId)?.supportsTools
    ? registry
        .listReadTools()
        .filter(
          (tool) =>
            !tool.currentTurnOnly && tool.name !== AI_SKILL_READ_TOOL && tool.inputSchema(allowed),
        )
        .map(({ name }) => name)
    : []
  const context = JSON.stringify({
    page: page && allowed.has(page.permission) ? page.title : null,
    reads,
    messages,
  })
  const redis = yield* RedisService
  const key = digestAiModelProjection([
    actor.id,
    actor.departmentId,
    aiAuthority(actor),
    conversation.id,
    latest.id,
    model.id,
    model.egressPolicyId,
    context,
  ])
  const prediction = yield* redis.getOrSetJson(
    'ai:prediction:' + key,
    predictionSchema,
    { ttlSeconds: 120 },
    Effect.gen(function* () {
      // 同一条回答只领取一次，切页、并发打开或中止后均不重复发起付费调用。
      if ((yield* redis.incrWithExpire('ai:prediction:claim:' + latest.id, 120)) !== 1) {
        return null
      }
      return yield* generatePrediction(actor.id, env, model, context)
    }),
  )
  if (
    !prediction ||
    messages.some(({ text }) => text === prediction) ||
    !isPredictionAllowed(prediction, reads)
  ) {
    return null
  }
  // 模型返回前，另一页可能已删除、归档会话或开始下一轮。
  const current = yield* findConversationRepo(conversation.id, { userId: actor.id })
  return current?.status === 'active' && current.messageCount === conversation.messageCount
    ? prediction
    : null
})

export const predictMessage = Effect.fn('ai.predictMessage')(function* (
  input: PredictAiMessageInput,
) {
  const prediction = yield* withCurrentAiAuthority(predictLatest(input))
  return prediction
    ? yield* withCurrentAiAuthority(Effect.succeed({ prediction }))
    : { prediction: null }
})

const requireActiveConversation = Effect.fnUntraced(function* (id: string) {
  const actor = yield* CurrentActor
  const conversation = yield* findConversationRepo(id, { userId: actor.id })
  if (!conversation) {
    return yield* appError('NOT_FOUND', { resource: 'AI 会话' })
  }
  if (conversation.departmentId !== actor.departmentId) {
    yield* archiveAiConversationRepo(conversation.id, actor.id).pipe(Effect.uninterruptible)
    return yield* conflictChat('当前所属部门已变更，请新建对话继续')
  }
  if (conversation.status !== 'active') {
    return yield* conflictChat('此会话已归档，请新建对话')
  }
  return conversation
})

export const assertCurrentAiTurn = Effect.fnUntraced(function* (
  turn: Pick<AiChatTurn, 'conversation'>,
) {
  const conversation = yield* requireActiveConversation(turn.conversation.id)
  if (conversation.messageCount !== turn.conversation.messageCount) {
    return yield* conflictChat('会话已开始新一轮任务，请重新发起请求')
  }
})

type TurnPage = Pick<
  Extract<ChatRequest, { trigger: 'submit-message' }>,
  'routeContext' | 'browserPageRead'
>

const turnContext = Effect.fnUntraced(function* (input: TurnPage, env: AiEnv) {
  const actor = yield* CurrentActor
  const allowed = yield* allowedActions(actor, ALL_PERMISSIONS)
  const redactions = new Set(env.aiRedactFields)
  const registry = yield* AiCapabilityRegistry
  const path = AiRouteContextSchema.safeParse(input.routeContext).data?.pathname
  const page = path ? registry.getPage(path) : undefined
  const sourcePathname = page && allowed.has(page.permission) ? page.pathname : null
  const { block: runtimeContextBlock } = buildRuntimeContextData({
    nowIso: (yield* currentInstant).toString(),
    actor: { ...actor, roleCodes: actor.roles.map((role) => role.code) },
    routePage: page ?? null,
    allowedPermissions: allowed,
    redactFields: redactions,
  })
  return { allowed, redactions, sourcePathname, runtimeContextBlock }
})

export const prepareAiChat = Effect.fn('ai.prepareChat')(function* (
  input: Extract<ChatRequest, { trigger: 'submit-message' }>,
  env: AiEnv,
  signal: AbortSignal,
) {
  const actor = yield* CurrentActor
  const ai = yield* AiService
  const explicitModel = input.modelId ? ai.resolveModel(input.modelId) : undefined
  if (input.modelId && !explicitModel) {
    return yield* invalidChat('所选模型不可用，请重新选择模型')
  }
  const conversation = input.conversationId
    ? yield* requireActiveConversation(input.conversationId)
    : null

  const model = explicitModel ?? ai.resolveModel(conversation?.modelId) ?? ai.resolveModel()
  if (!model) {
    return yield* invalidChat('没有可用的 AI 模型')
  }
  if (conversation && model.egressPolicyId !== conversation.egressPolicyId) {
    return yield* conflictChat('此模型需要新建对话')
  }

  const { allowed, redactions, runtimeContextBlock, sourcePathname } = yield* turnContext(
    input,
    env,
  )
  const current = makeAiUserContext(input.message.text, runtimeContextBlock)
  const registry = yield* AiCapabilityRegistry
  const dictTask =
    sourcePathname === '/system/dicts' && input.dictView
      ? { ...input.dictView, intent: input.message.text }
      : undefined
  const selectionTask =
    sourcePathname === '/system/users' && input.selectionView
      ? { ...input.selectionView, intent: input.message.text }
      : undefined
  const intent = input.message.text
  const selectionIntent =
    /勾选|选中|所选|选择|全选|已选|打勾|勾上|勾了|勾的|所勾|selected|checked|select all/i.test(
      intent,
    ) && /停用|禁用|disable|deactivate/i.test(intent)
  const mixed = selectionIntent && /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(intent)
  if (mixed) {
    return yield* invalidChat(
      '请明确使用页面勾选的账号，还是单独提供完整账号 ID 列表，二者不能混用',
    )
  }
  const selected =
    selectionIntent && !/^(?:请)?(?:筛选并)?(?:全选|选中).*停用(?:的)?账号[。！! ]*$/.test(intent)
  const disableTask = selected && sourcePathname === '/system/users' ? input.disableView : undefined
  // 只要求页面填写时，即使视图不可用，也不可退回聊天写入。
  const prefill =
    !intent.startsWith('/tool ') &&
    /预填|填好|先填|帮我填|填入|填到|填表|填给我看|^(?:请)?填(?:写)?\s|不要保存|别保存|prefill|fill in|without saving/i.test(
      intent,
    )
  const formTask =
    prefill && input.formView && sourcePathname
      ? { ...input.formView, pathname: sourcePathname }
      : undefined
  const modules = yield* ModuleRegistry
  const definitions = model.supportsTools
    ? describeAiTools(
        registry,
        allowed,
        input.browserPageRead,
        Boolean(dictTask),
        Boolean(selectionTask),
        {
          approvals: Boolean(modules.approvalRequirement),
          selected,
          preview: Boolean(disableTask),
          intent,
          prefill,
          formPath: formTask?.pathname,
        },
      )
    : []
  const limits = {
    instructions: definitions.some(({ name }) => name === editLayout)
      ? [AI_SYSTEM_PROMPT, layoutInstructions].join('\n')
      : definitions.length
        ? AI_SYSTEM_PROMPT
        : AI_TEXT_PROMPT,
    current,
    supportsTools: model.supportsTools,
    contextWindowTokens: model.contextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    maxInputTokens: env.AI_CONTEXT_MAX_TOKENS,
    maxMessages: env.AI_CONTEXT_MAX_MESSAGES,
    toolTokens: aiToolTokens(definitions),
  }
  const precheck = buildModelContextWindow({ ...limits, history: [] })
  if (!precheck) {
    return yield* invalidChat('当前请求超出模型上下文容量，请缩短输入或减少页面筛选条件')
  }

  const requestContext = yield* CurrentRequestContext
  if (!requestContext) {
    return yield* appError('INTERNAL_SERVER_ERROR')
  }
  if (signal.aborted) {
    return yield* Effect.interrupt
  }
  const quota = yield* acquirePreparedStream(
    actor.id,
    env,
    precheck.windowStats.estInput + model.maxOutputTokens,
  )
  const started = yield* Clock.currentTimeMillis
  const { history, replayStats, hiddenSources } = conversation
    ? yield* loadChatHistory(conversation.id, env, model)
    : { history: [], replayStats: emptyReplayStats(), hiddenSources: 0 }
  const window = buildModelContextWindow({ ...limits, history, hiddenSources })
  if (!window) {
    return yield* invalidChat('当前请求超出模型上下文容量')
  }
  const turn = yield* startAiTurnRepo({
    conversationId: conversation?.id,
    userId: actor.id,
    departmentId: actor.departmentId,
    modelId: model.id,
    egressPolicyId: model.egressPolicyId,
    title: Array.from(input.message.text).slice(0, 40).join(''),
    entryRoute: sourcePathname,
    messageId: input.message.id,
    text: input.message.text,
    traceId: requestContext.traceId,
  })
  return {
    ...turn,
    model,
    reasoningEffort: input.reasoningEffort,
    proposalRequest: definitions.some((d) => d.name === 'proposeChange')
      ? { key: input.message.id, intent: input.message.text }
      : undefined,
    dictTask,
    selectionTask,
    disableTask,
    formTask,
    intent,
    navigationTaskId: model.supportsTools ? input.message.id : undefined,
    definitions,
    limits: { ...limits, hiddenSources },
    windowStats: window.windowStats,
    replayStats,
    runtimeContextBlock,
    sourcePathname,
    redactRulesCount: redactions.size,
    history,
    started,
    redactions,
    quota,
  }
}, Effect.scoped)

export type AiChatTurn = Effect.Success<ReturnType<typeof prepareAiChat>>

type LedgerTurn = Pick<AiChatTurn, 'conversation' | 'assistantId' | 'redactions' | 'model'>

function captureSnapshot(
  turn: LedgerTurn,
  permissions: readonly Permission[],
  values: Pick<AiExecutionSnapshot, 'cardArgs' | 'cardResult' | 'modelArgs' | 'modelOutput'>,
  projection?: AiCreateFieldProjection,
) {
  const projected = redactSnapshotValues(values, turn.redactions)
  return {
    snapshotJson: {
      projectionVersion: AI_SNAPSHOT_PROJECTION_VERSION,
      requiredReadPermissions: [...new Set(permissions)],
      redactFieldsHash: redactHash(turn.redactions),
      egressPolicyId: turn.model.egressPolicyId,
      ...projected.values,
      ...(projection && {
        fieldProjection: {
          version: projection.version,
          modelDigest: digestAiModelProjection({
            input: projected.values.modelArgs,
            output: projected.values.modelOutput,
          }),
        },
      }),
    } satisfies AiExecutionSnapshot,
    redactHits: projected.redactHits,
  }
}

const ledgerIdentity = Effect.fnUntraced(function* (
  turn: LedgerTurn,
  callId: string,
  reads: readonly Permission[],
) {
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  if (!request) {
    return yield* appError('INTERNAL_SERVER_ERROR')
  }
  return {
    conversationId: turn.conversation.id,
    messageId: turn.assistantId,
    toolCallId: `${turn.assistantId}:${callId}`,
    actorId: actor.id,
    departmentId: actor.departmentId,
    traceId: request.traceId,
    scopeSnapshot: toScopeSnapshot(resolveDataScope(actor, reads)),
  }
})

export const recordAiPageReadCredential = Effect.fn('ai.recordPageReadCredential')(function* (
  turn: LedgerTurn,
  input: { pathname: AiRouteContext['pathname']; field: 'filters' | 'selection' },
  callId: string,
) {
  const { pathname, field } = input
  const registry = yield* AiCapabilityRegistry
  const page = registry.getPage(pathname)
  if (!page) {
    return yield* appError('FORBIDDEN', { action: 'ai:use' })
  }
  const requiredPermission = page.permission
  const permissions = yield* authorizeAiPageRead(page, field)
  const metadata = { pathname, field }
  const { snapshotJson } = captureSnapshot(turn, permissions, {
    cardArgs: metadata,
    cardResult: metadata,
    modelArgs: metadata,
    modelOutput: metadata,
  })
  const row = yield* insertToolExecutionRepo({
    ...(yield* ledgerIdentity(turn, callId, permissions)),
    riskTier: 'read',
    toolName: AI_PAGE_READ_TOOL,
    requiredPermission,
    argsJson: metadata,
    snapshotJson,
    executionStatus: 'succeeded',
    approvalStatus: 'not_required',
  })
  return row.id
})

/** 只把本轮可见组件的授权凭证留在账本，布局参数只进入本次模型输入。 */
export const readAiWorkbench = Effect.fn('ai.readWorkbench')(function* (
  turn: AiChatTurn,
  callId: string,
  toolName: typeof readLayout | typeof listComponents,
  existing?: WorkbenchDraft,
) {
  yield* assertCurrentAiTurn(turn)
  const base = existing?.base ?? (yield* workbench())
  const draft = existing ?? { base, definition: base.definition, edits: [], complete: false }
  const optional = ['audit:read', 'ops:read'].filter(isPermission)
  const allowed = yield* allowedActions(yield* CurrentActor, optional)
  const scopes: ReadonlySet<string> = allowed
  const permissions: Permission[] = [
    ...new Set<Permission>([
      'ai:use',
      ...allowed,
      ...Array.from<string>(workbenchPermissions(draft.definition)).filter(isPermission),
    ]),
  ]
  const catalog = {
    components: workbenchCatalog({ audit: allowed.has('audit:read'), ops: scopes.has('ops:read') }),
    widths: workbenchProps.Metric.shape.width.options,
    ranges: ['shared', ...workbenchProps.Board.shape.range.options],
  }
  for (const permission of permissions) {
    yield* authorizeAction(permission)
  }
  const metadata = { revision: base.revision }
  const { snapshotJson } = captureSnapshot(turn, permissions, {
    cardArgs: {},
    modelArgs: {},
    cardResult: metadata,
    modelOutput: metadata,
  })
  const entry = yield* insertToolExecutionRepo({
    ...(yield* ledgerIdentity(turn, callId, permissions)),
    toolName,
    riskTier: 'read',
    requiredPermission: 'ai:use',
    argsJson: {},
    snapshotJson,
    executionStatus: 'succeeded',
    approvalStatus: 'not_required',
  })
  return { draft, id: entry.id, catalog }
})

export const commitAiWorkbench = Effect.fn('ai.commitWorkbench')(function* (
  turn: AiChatTurn,
  draft: WorkbenchDraft,
  callId: string,
  sources: string[],
  signal: AbortSignal,
) {
  const db = yield* DbService
  const mode = layoutIntent(turn.intent)
  if (
    !draft.complete ||
    !mode ||
    mode === 'read' ||
    !turn.definitions.some((tool) => tool.name === editLayout && tool.riskTier === 'preference') ||
    draft.edits.some(
      (edit) => edit.op === 'removeHidden' || (edit.op === 'rebuild' && mode !== 'rebuild'),
    )
  ) {
    return yield* invalidChat('缺少明确的工作台编辑请求')
  }
  const cancelled = () => signal.aborted
  return yield* db.withTransaction(
    withCurrentAiAuthority(
      Effect.gen(function* () {
        const actor = yield* CurrentActor
        yield* lockActiveConversationRepo(turn.conversation.id, actor.id, actor.departmentId)
        yield* assertCurrentAiTurn(turn)
        const permissions: Permission[] = [
          ...new Set<Permission>([
            'ai:use',
            ...Array.from<string>([
              ...workbenchPermissions(draft.base.definition),
              ...workbenchPermissions(draft.definition),
            ]).filter(isPermission),
          ]),
        ]
        for (const permission of permissions) {
          yield* authorizeAction(permission)
        }
        if (cancelled()) {
          return yield* Effect.interrupt
        }
        const receipt = yield* saveWorkbench(
          {
            requestId: turn.assistantId,
            sourceVersionId: draft.base.versionId,
            presetRevision: draft.base.presetRevision,
            revision: draft.base.revision,
            edits: draft.edits,
            mode: 'select',
          },
          turn.conversation.id,
        )
        const summary = { changes: draft.edits.length }
        const { snapshotJson } = captureSnapshot(turn, permissions, {
          cardArgs: summary,
          modelArgs: summary,
          cardResult: receipt,
          modelOutput: { selected: receipt.selected, revision: receipt.revision },
        })
        const row = yield* insertToolExecutionRepo({
          ...(yield* ledgerIdentity(turn, callId, permissions)),
          toolName: editLayout,
          riskTier: 'preference',
          requiredPermission: 'ai:use',
          argsJson: summary,
          resultSummary: snapshotJson.cardResult,
          snapshotJson,
          executionStatus: 'succeeded',
          approvalStatus: 'not_required',
        })
        const part = {
          type: 'tool-editWorkbench',
          executionId: row.id,
          requiredReadPermission: 'ai:use',
          projectionVersion: AI_SNAPSHOT_PROJECTION_VERSION,
          projectionDigest: digestAiModelProjection({
            input: snapshotJson.modelArgs,
            output: snapshotJson.modelOutput,
          }),
        }
        yield* attachWorkbenchReceiptRepo(turn.assistantId, part, [...sources, row.id])
        if (cancelled()) {
          return yield* Effect.interrupt
        }
        return { receipt, id: row.id }
      }),
      'approval',
    ),
  )
})

export const recordAiFailedToolExecution = Effect.fn('ai.recordFailedToolExecution')(function* (
  turn: LedgerTurn,
  input: {
    toolName: string
    callId: string
    riskTier: 'read' | 'write' | 'preference'
    requiredPermission: Permission
    errorCode: AiActionableToolError['code']
    captureSource?: boolean
    optionalReadPermissions?: readonly Permission[]
  },
) {
  const { callId, captureSource, optionalReadPermissions, ...metadata } = input
  let snapshotJson: AiExecutionSnapshot | undefined
  if (captureSource) {
    const optional = optionalReadPermissions ?? []
    const allowed = optional.length
      ? yield* allowedActions(yield* CurrentActor, optional)
      : new Set<Permission>()
    const permissions = [
      ...new Set([
        metadata.requiredPermission,
        ...optional.filter((permission) => allowed.has(permission)),
      ]),
    ]
    const minimal = { errorCode: metadata.errorCode }
    snapshotJson = captureSnapshot(turn, permissions, {
      cardArgs: {},
      cardResult: minimal,
      modelArgs: {},
      modelOutput: minimal,
    }).snapshotJson
  }
  return yield* recordFailedToolRepo({
    ...(yield* ledgerIdentity(
      turn,
      callId,
      snapshotJson?.requiredReadPermissions ?? [metadata.requiredPermission],
    )),
    ...metadata,
    argsJson: {},
    ...(snapshotJson ? { snapshotJson } : {}),
    executionStatus: 'failed',
    approvalStatus: 'not_required',
  })
})

export const executeAiReadTool = Effect.fn('ai.executeReadTool')(function* (
  turn: AiChatTurn,
  name: string,
  input: unknown,
  callId: string,
  options?: { requiredReadPermissions?: readonly Permission[]; requiredPermission?: Permission },
) {
  const registry = yield* AiCapabilityRegistry
  const tool = registry.getReadTool(name)
  if (!tool || !turn.definitions.some((definition) => definition.name === name)) {
    return yield* invalidChat('此只读工具不可用')
  }
  const requestContext = yield* CurrentRequestContext
  const activeTx = yield* CurrentTx
  if (activeTx || !requestContext) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'AI 业务读取必须从请求上下文在事务外执行',
    })
  }
  const plan = yield* Effect.try({
    try: () => tool.parse(input),
    catch: (cause) =>
      cause instanceof z.ZodError
        ? invalidChat('工具参数无效')
        : appError('INTERNAL_SERVER_ERROR', undefined, { cause }),
  })
  const permissions = [
    ...new Set([
      plan.permission,
      ...plan.requiredReadPermissions,
      ...(options?.requiredReadPermissions ?? []),
      ...(options?.requiredPermission ? [options.requiredPermission] : []),
    ]),
  ]
  for (const permission of permissions) {
    yield* authorizeAction(permission)
  }
  const identity = yield* ledgerIdentity(turn, callId, permissions)
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis
      const read = yield* Effect.exit(
        restore(
          plan.execute().pipe(
            Effect.flatMap((result) => {
              if (
                result &&
                typeof result === 'object' &&
                'kind' in result &&
                result.kind === 'recoverable_error'
              ) {
                const error = AiActionableToolErrorSchema.safeParse(
                  'error' in result ? result.error : undefined,
                ).data
                return error
                  ? actionableReadFailure(error, plan.permission)
                  : appError('INTERNAL_SERVER_ERROR')
              }
              const parsed = JsonSchema.safeParse(result)
              return parsed.success
                ? Effect.succeed(parsed.data)
                : appError('INTERNAL_SERVER_ERROR', undefined, { message: '无法读取工具结果' })
            }),
          ),
        ),
      )
      const end = yield* Clock.currentTimeMillis
      const metadata = {
        ...identity,
        toolName: name,
        riskTier: 'read',
        requiredPermission: plan.permission,
        approvalStatus: 'not_required',
        durationMs: Math.max(0, end - start),
      } as const
      if (Exit.isFailure(read)) {
        const failure = Option.getOrUndefined(Exit.findErrorOption(read))
        const errorCode =
          AiActionableToolErrorSchema.safeParse(failure?.cause).data?.code ??
          failure?.code ??
          'INTERNAL_SERVER_ERROR'
        yield* insertToolExecutionRepo({
          ...metadata,
          argsJson: {},
          executionStatus: Exit.hasInterrupts(read) ? 'cancelled' : 'failed',
          errorCode: Exit.hasInterrupts(read) ? null : errorCode,
        })
        return yield* Effect.failCause(read.cause)
      }
      const { snapshotJson, redactHits } = captureSnapshot(turn, permissions, {
        cardArgs: tool.projectCardArgs?.(plan.args) ?? null,
        cardResult: tool.projectCardResult ? tool.projectCardResult(read.value) : read.value,
        modelArgs: plan.args,
        // 在快照层统一裁剪四种投影，保留模型结果中的脱敏命中计数。
        modelOutput: tool.projectForModel(read.value, new Set()).value,
      })
      const execution = yield* insertToolExecutionRepo({
        ...metadata,
        executionStatus: 'succeeded',
        // 仅当轮结果不落快照，历史、审计及依赖它的提案统一按无来源凭证处理。
        ...(tool.currentTurnOnly
          ? { argsJson: {} }
          : {
              argsJson: {
                toolVersion: tool.canReplayFilters ? 3 : 2,
                input: snapshotJson.modelArgs,
              },
              resultSummary: summarizeAiToolProjection(snapshotJson.modelOutput),
              snapshotJson,
            }),
      })
      const { modelArgs, modelOutput } = snapshotJson
      return {
        card: currentToolCard(execution, snapshotJson.cardArgs, snapshotJson.cardResult),
        finalAnswer: tool.finalAnswer?.(modelOutput, modelArgs),
        modelArgs,
        modelOutput,
        redactHits,
        part: {
          type: `tool-${name}`,
          executionId: execution.id,
          requiredReadPermission: plan.permission,
          projectionVersion: AI_SNAPSHOT_PROJECTION_VERSION,
          // 菜单判定只有少量可能结果，已知目标时也不能通过摘要反推出结论。
          projectionDigest: digestAiModelProjection(
            tool.currentTurnOnly ? null : { input: modelArgs, output: modelOutput },
          ),
        } satisfies AiJson,
      }
    }),
  )
})

export const finishAiChat = Effect.fn('ai.finishChat')(function* (
  turn: Pick<AiChatTurn, 'assistantId' | 'conversation' | 'model' | 'started' | 'quota'>,
  result: Omit<TurnResult, 'latencyMs'>,
  cacheReadTokens: number | undefined,
  usageEstimated = false,
) {
  const wide = yield* CurrentWideEvent
  const end = yield* Clock.currentTimeMillis
  const latencyMs = Math.max(0, end - turn.started)
  wide?.addFields({
    aiModelId: turn.model.id,
    aiFinishReason: result.finishReason,
    aiUsage: {
      input: result.inputTokens,
      output: result.outputTokens,
      cacheRead: cacheReadTokens ?? null,
      ...(usageEstimated && { estimated: true }),
    },
    aiLatencyMs: latencyMs,
  })
  const registry = yield* AiCapabilityRegistry
  const references = result.parts.flatMap((part) => {
    const ref = AiStoredToolPartSchema.safeParse(part)
    return ref.success ? [ref.data] : []
  })
  const currentOnly = references.some(
    (ref) => registry.getReadTool(ref.type.slice('tool-'.length))?.currentTurnOnly,
  )
  const stored = currentOnly ? { ...result, parts: references, searchText: '' } : result
  yield* finishAiTurnRepo(turn.assistantId, turn.conversation.id, { ...stored, latencyMs }).pipe(
    Effect.ensuring(
      turn.quota.release().pipe(Effect.catch(() => Effect.logWarning('无法释放 AI 会话配额'))),
    ),
  )
}, Effect.uninterruptible)

function parseToolInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
): Effect.Effect<z.output<S>, AppError> {
  const parsed = schema.safeParse(input)
  return parsed.success
    ? Effect.succeed(parsed.data)
    : appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
}

export const proposeAiWriteTool = Effect.fn('ai.proposeWriteTool')(function* (
  turn: AiChatTurn,
  name: string,
  input: unknown,
  callId: string,
  sourceExecutionIds: string[],
) {
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  const registry = yield* AiCapabilityRegistry
  const tool = registry.getWriteTool(name)
  if (
    legacyWriteBlocked(name) ||
    !tool ||
    (tool.acceptIntent && !tool.acceptIntent(turn.intent)) ||
    !request ||
    !turn.definitions.some((definition) => definition.name === name)
  ) {
    return yield* invalidChat('此写工具不可用')
  }
  yield* authorizeAction('ai:use')
  yield* authorizeAction('ai:mutate')
  yield* authorizeAction(tool.permission)
  const parsed = yield* parseToolInput(tool.schema, input)
  const permissions = registry.writeToolReadPermissions(tool.name, parsed)
  if (!permissions) {
    return yield* invalidChat('无法核验工具参数所需的读权限')
  }
  for (const permission of permissions) {
    yield* authorizeAction(permission)
  }
  const identity = yield* ledgerIdentity(turn, callId, permissions)
  const projection = tool.createFieldProjection
  const db = yield* DbService
  const execution = yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockActiveConversationRepo(turn.conversation.id, actor.id, actor.departmentId)
      const original = yield* parseToolInput(z.record(z.string(), JsonSchema), parsed)
      const proposalJson = yield* tool.buildProposal(original, {
        redactFields: turn.redactions,
        lock: false,
      })
      const args = tool.normalizeArgs?.(original, proposalJson) ?? original
      const rawArgs = Unmasked.from(args)
      const cardArgs = projection ? rawArgs.project(projection.cardArgs) : args
      const modelArgs = projection ? rawArgs.project(projection.modelArgs) : args
      if (cardArgs === null || modelArgs === null) {
        return yield* invalidChat('工具参数无法生成审批预览')
      }
      const { snapshotJson } = captureSnapshot(
        turn,
        permissions,
        { cardArgs, cardResult: null, modelArgs, modelOutput: null },
        projection,
      )
      const now = yield* Clock.currentTimeMillis
      return yield* insertPendingApprovalRepo(
        {
          ...identity,
          proposalJson,
          snapshotJson,
          toolName: tool.name,
          riskTier: 'write',
          requiredPermission: tool.permission,
          argsJson: args,
          approvalStatus: 'pending',
          executionStatus: 'pending',
          expiresAt: Temporal.Instant.fromEpochMilliseconds(now).add({ minutes: 15 }),
          traceId: request.traceId,
        },
        {
          requiredReadPermission: tool.readPermission,
          projectionVersion: projection?.version ?? AI_SNAPSHOT_PROJECTION_VERSION,
          projectionDigest:
            snapshotJson.fieldProjection?.modelDigest ??
            digestAiModelProjection({
              input: snapshotJson.modelArgs,
              output: snapshotJson.modelOutput,
            }),
        },
        sourceExecutionIds,
      )
    }),
  )
  if (projection) {
    const card = projectCreateExecution(projection, execution, turn.redactions)
    return currentToolCard(execution, card?.args ?? null, null, {
      proposal: card?.proposal,
      changeSummary: tool.description,
    })
  }
  return currentToolCard(execution, execution.snapshotJson?.cardArgs ?? null, null, {
    proposal: publicProposal(execution, turn.redactions, false, tool.proposalSpec) ?? undefined,
    changeSummary: tool.description,
  })
})

type ApprovalRequest = Exclude<ChatRequest, { trigger: 'submit-message' }>

const authorizeApproval = Effect.fnUntraced(function* (
  execution: ToolExecution,
  requireReadPermissions: boolean,
) {
  yield* authorizeAction('ai:mutate')
  const registry = yield* AiCapabilityRegistry
  const tool = registry.getWriteTool(execution.toolName)
  if (!tool || tool.permission !== execution.requiredPermission) {
    return yield* appError('FORBIDDEN', { action: 'ai:mutate' })
  }
  yield* authorizeAction(tool.permission)
  const permissions = registry.writeToolReadPermissions(tool.name, execution.argsJson)
  if (!permissions) {
    return yield* conflictChat('审批参数缺失或已损坏，请重新发起')
  }
  if (requireReadPermissions) {
    for (const permission of permissions) {
      yield* authorizeAction(permission)
    }
  }
})

function isCommittedApprovalReplay(execution: ToolExecution) {
  return execution.approvalStatus === 'approved' && execution.executionStatus === 'succeeded'
}

function canClaimApproval(execution: ToolExecution, now: Temporal.Instant) {
  return (
    execution.approvalStatus === 'pending' &&
    execution.executionStatus === 'pending' &&
    execution.expiresAt !== null &&
    Temporal.Instant.compare(execution.expiresAt, now) > 0
  )
}

export const decideAiTool = Effect.fn('ai.decideTool')(function* (input: ApprovalRequest) {
  const actor = yield* CurrentActor
  yield* authorizeAction('ai:use')
  const conversation = yield* requireActiveConversation(input.conversationId)
  const identity = {
    conversationId: input.conversationId,
    executionId: input.executionId,
    actorId: actor.id,
  }
  let checkedSources: string[] | null = null
  if (input.trigger === 'approve-tool') {
    const entry = yield* findApprovalRepo(identity)
    if (!entry || entry.execution.departmentId !== actor.departmentId) {
      return yield* appError('NOT_FOUND', { resource: 'AI 审批单' })
    }
    yield* authorizeApproval(entry.execution, !isCommittedApprovalReplay(entry.execution))
    if (
      legacyWriteBlocked(entry.execution.toolName) &&
      !isCommittedApprovalReplay(entry.execution)
    ) {
      return yield* conflictChat('旧提案已隔离，请核对账本后重新发起')
    }
    if (canClaimApproval(entry.execution, yield* currentInstant)) {
      if (
        !AiWriteProposalSchema.safeParse(entry.execution.proposalJson).success ||
        !AiExecutionSnapshotSchema.safeParse(entry.execution.snapshotJson).success ||
        !AiScopeSnapshotSchema.safeParse(entry.execution.scopeSnapshot).success
      ) {
        return yield* conflictChat('审批提案快照缺失或已损坏，请重新发起')
      }
      yield* requireApprovalSources(entry, conversation)
      checkedSources = entry.sourceExecutionIds
    }
  }

  const db = yield* DbService
  const { execution, changed } = yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockActiveConversationRepo(conversation.id, actor.id, actor.departmentId)
      const entry = yield* findApprovalRepo(identity)
      if (!entry || entry.execution.departmentId !== actor.departmentId) {
        return yield* appError('NOT_FOUND', { resource: 'AI 审批单' })
      }
      const registry = yield* AiCapabilityRegistry
      const tool = registry.getWriteTool(entry.execution.toolName)
      if (
        input.trigger === 'approve-tool' &&
        tool?.lockApprovalUsers &&
        entry.execution.approvalStatus === 'pending'
      ) {
        yield* tool.lockApprovalUsers(entry.execution.argsJson)
      }
      return yield* withCurrentAiAuthority(
        Effect.gen(function* () {
          if (input.trigger === 'approve-tool') {
            yield* authorizeApproval(entry.execution, !isCommittedApprovalReplay(entry.execution))
            if (
              canClaimApproval(entry.execution, yield* currentInstant) &&
              (checkedSources === null ||
                canonicalProjection(checkedSources) !==
                  canonicalProjection(entry.sourceExecutionIds))
            ) {
              return yield* appError('FORBIDDEN', { action: 'ai:mutate' })
            }
          }

          const claimed = yield* decideApprovalRepo({
            ...identity,
            trigger: input.trigger,
            reason: input.trigger === 'reject-tool' ? input.reason : undefined,
          })
          if (!claimed) {
            const current = yield* findApprovalRepo(identity)
            if (!current) {
              return yield* appError('NOT_FOUND', { resource: 'AI 审批单' })
            }
            const transition = AI_APPROVAL_TRANSITIONS[input.trigger]
            if (
              current.execution.approvalStatus !== transition.approvalStatus ||
              current.execution.executionStatus !== transition.terminal
            ) {
              return yield* appError(
                'CONFLICT',
                { resource: 'AI 审批单' },
                {
                  message: '审批单已处理或已过期',
                },
              )
            }
            return { execution: current.execution, changed: false }
          }
          if (input.trigger === 'reject-tool') {
            return { execution: claimed, changed: true }
          }

          if (
            !tool ||
            tool.name !== claimed.toolName ||
            canonicalProjection(claimed.argsJson) !== canonicalProjection(entry.execution.argsJson)
          ) {
            return yield* conflictChat(AI_TARGET_CHANGED_MESSAGE)
          }
          const frozen = AiWriteProposalSchema.safeParse(claimed.proposalJson).data
          if (
            !frozen ||
            !AiExecutionSnapshotSchema.safeParse(claimed.snapshotJson).success ||
            !AiScopeSnapshotSchema.safeParse(claimed.scopeSnapshot).success
          ) {
            return yield* conflictChat('审批提案快照缺失或已损坏，请重新发起')
          }
          const { decisions } = yield* replayExecutions([entry], conversation)
          const decision = decisions.get(claimed.id)
          if (!decision?.sourceMatches) {
            return yield* appError('FORBIDDEN', { action: 'ai:mutate' })
          }
          const args = yield* parseToolInput(z.record(z.string(), JsonSchema), claimed.argsJson)
          const fields = new Set((yield* currentAiEnv).aiRedactFields)
          if (tool.createFieldProjection) {
            const card = projectAiCreateCard(
              tool.createFieldProjection,
              Unmasked.from(args),
              fields,
            )
            if (
              !card ||
              canonicalProjection(card.args) !== canonicalProjection(decision.card.args)
            ) {
              return yield* conflictChat(AI_TARGET_CHANGED_MESSAGE)
            }
          }
          const live = yield* tool.buildProposal(args, { redactFields: new Set(), lock: true })
          if (
            live.kind !== frozen.kind ||
            (live.kind === 'update' &&
              frozen.kind === 'update' &&
              (live.target.resourceId !== frozen.target.resourceId ||
                canonicalProjection(live.precondition) !==
                  canonicalProjection(frozen.precondition)))
          ) {
            return yield* conflictChat(AI_TARGET_CHANGED_MESSAGE)
          }
          const started = yield* Clock.currentTimeMillis
          const idempotency = yield* IdempotencyService
          const auditLogIds: string[] = []
          const outcome = yield* idempotency.execute(
            { scope: `ai:tool:${tool.name}`, key: claimed.id, payload: claimed.argsJson },
            tool.execute(claimed.argsJson).pipe(
              Effect.map(({ id }) => ({ status: 200, body: { resourceId: id } })),
              Effect.provideService(CurrentAuditLogCollector, auditLogIds),
            ),
          )
          if (auditLogIds.length === 0) {
            return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
              why: '审批写入缺少同事务业务审计',
            })
          }
          const ended = yield* Clock.currentTimeMillis
          const result = tool.createFieldProjection
            ? Unmasked.from(outcome.response.body).project(tool.createFieldProjection.result)
            : outcome.response.body
          const execution = yield* completeApprovalRepo(
            identity,
            auditLogIds,
            redactAiFields(result, fields),
            Math.max(0, ended - started),
          )
          return { execution, changed: true }
        }),
        'approval',
      )
    }),
  )
  return { conversation, execution, changed }
})

export type AiDecision = Effect.Success<ReturnType<typeof decideAiTool>>

export const aiDecisionReceipt = Effect.fn('ai.decisionReceipt')(function* (decision: AiDecision) {
  const {
    conversationId,
    id: executionId,
    toolName,
    approvalStatus,
    executionStatus,
  } = decision.execution
  const visibility =
    executionStatus === 'succeeded'
      ? (yield* replayExecutions(
          yield* listReplayExecutionsRepo(conversationId, decision.execution.actorId, [
            executionId,
          ]),
          decision.conversation,
        )).decisions.get(executionId)
      : undefined
  const resultSummary = visibility?.sourceMatches ? visibility.card.result : null
  return { conversationId, executionId, toolName, approvalStatus, executionStatus, resultSummary }
})

export const prepareAiContinuation = Effect.fn('ai.prepareContinuation')(function* (
  decision: AiDecision,
  receipt: Effect.Success<ReturnType<typeof aiDecisionReceipt>>,
  options: Pick<ChatRequest, 'modelId' | 'reasoningEffort'> & TurnPage,
  env: AiEnv,
  signal: AbortSignal,
) {
  const { modelId, reasoningEffort } = options
  const actor = yield* CurrentActor
  const ai = yield* AiService
  const { conversation } = decision
  const model = modelId
    ? ai.resolveModel(modelId)
    : (ai.resolveModel(conversation.modelId) ?? ai.resolveModel())
  if (!model) {
    return yield* invalidChat('所选模型不可用，未续写回复')
  }
  if (model.egressPolicyId !== conversation.egressPolicyId) {
    return yield* conflictChat('此模型需要新建对话，未续写回复')
  }
  const { history, replayStats, hiddenSources, decisions } = yield* loadChatHistory(
    conversation.id,
    env,
    model,
    [receipt.executionId],
  )
  const registry = yield* AiCapabilityRegistry
  const writeTool = registry.getWriteTool(receipt.toolName)
  const description =
    receipt.resultSummary !== null && writeTool && decisions.get(receipt.executionId)?.sourceMatches
      ? writeTool.description
      : undefined
  const text =
    receipt.executionStatus === 'cancelled'
      ? '用户已拒绝本次操作。'
      : description
        ? `用户已确认，操作已完成：${description}。`
        : '用户已确认，操作已完成。'
  const { redactions, runtimeContextBlock, sourcePathname } = yield* turnContext(options, env)
  const current = makeAiUserContext(`请简短说明以下审批结果。\n${text}`, runtimeContextBlock)
  const limits = {
    instructions: AI_TEXT_PROMPT,
    current: { ...current, sourceIds: description ? [receipt.executionId] : [] },
    hiddenSources,
    supportsTools: false,
    contextWindowTokens: model.contextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    maxInputTokens: env.AI_CONTEXT_MAX_TOKENS,
    maxMessages: env.AI_CONTEXT_MAX_MESSAGES,
    toolTokens: 0,
  }
  const window = buildModelContextWindow({ ...limits, history })
  if (!window) {
    return yield* invalidChat('模型上下文预算不足，未续写回复')
  }
  const request = yield* CurrentRequestContext
  if (!request) {
    return yield* appError('INTERNAL_SERVER_ERROR')
  }
  if (signal.aborted) {
    return yield* Effect.interrupt
  }
  const quota = yield* acquirePreparedStream(
    actor.id,
    env,
    window.windowStats.estInput + model.maxOutputTokens,
  )
  const started = yield* Clock.currentTimeMillis
  const added = yield* startAiContinuationRepo(
    conversation.id,
    actor.id,
    actor.departmentId,
    model.id,
    conversation.egressPolicyId,
    request.traceId,
  )
  return {
    ...added,
    model,
    reasoningEffort,
    proposalRequest: undefined,
    dictTask: undefined,
    selectionTask: undefined,
    disableTask: undefined,
    formTask: undefined,
    intent: '',
    navigationTaskId: undefined,
    started,
    quota,
    limits,
    definitions: [],
    history,
    replayStats,
    runtimeContextBlock,
    sourcePathname,
    windowStats: window.windowStats,
    redactRulesCount: redactions.size,
    redactions,
  } satisfies AiChatTurn
}, Effect.scoped)

const CLEANUP_BATCH_LIMIT = 1_000
const CLEANUP_MAX_BATCHES = 20

export const cleanupExpiredAiConversations = Effect.fn('ai.cleanupRetention')(function* () {
  const registry = yield* AiCapabilityRegistry
  const retentionDays = yield* registry.resolveRetentionDays()
  const now = yield* Clock.currentTimeMillis
  const cutoff = Temporal.Instant.fromEpochMilliseconds(now).subtract({
    hours: retentionDays * 24,
  })
  let deletedCount = 0
  for (const kind of ['conversations', 'runs'] as const) {
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch += 1) {
      const deleted = yield* deleteExpiredAiBatchRepo(kind, cutoff, CLEANUP_BATCH_LIMIT)
      deletedCount += deleted
      if (deleted < CLEANUP_BATCH_LIMIT) {
        break
      }
    }
  }
  return { retentionDays, deletedCount }
})
