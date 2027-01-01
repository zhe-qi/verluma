import { createHash } from 'node:crypto'

import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { currentTaskPreferences } from '#features/ai-runs/queries'
import { AiService } from '#infra/ai/ai.layer'
import { type AiEnv, AiEnvService } from '#infra/ai/env'
import { AuthzService } from '#infra/authz.layer'
import { AiCapabilityRegistry, type AiCapabilityRegistryShape } from '#shared/ai/capabilities'
import {
  type AiCreateFieldProjection,
  projectAiCreateCard,
  Unmasked,
} from '#shared/ai/field-projection'
import { AI_SKILL_READ_TOOL } from '#shared/ai/skills'
import { publicProposal } from '#shared/ai/write-proposal'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { createRowAccessCheck, resolveDataScope, canAccessRow } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  AI_PAGE_READ_TOOL,
  ALL_PERMISSIONS,
  AiPageReadTargetSchema,
  AiStoredToolPartSchema,
  buildCursorPage,
  buildOffsetPage,
  type ListAiAuditConversationsInput,
  type ListAiAuditToolExecutionsInput,
  type ListAiConversationsInput,
  type ListAiMessagesInput,
  AiExecutionSnapshotSchema,
  AiWriteProposalSchema,
  type Permission,
} from '@verluma/contract'

import { editLayout, listComponents, readLayout } from './ai.logic.ts'
import {
  canShowAuditMessage,
  hasAuditProposalReadScope,
  hasAuditReadPayloadScope,
  redactAiFields,
  summarizeAiToolProjection,
  groupAuditLogIds,
  HIDDEN_HISTORY,
  messageExecutionIds,
  parseMessageCursor,
  replayMessage,
  toAuditConversation,
  toAuditExecution,
  toAuditMessage,
  toConversation,
  canAccessExecutionSnapshot,
  projectReplayHistory,
  toScopeSnapshot,
  type AiReplayDecision,
  canonicalProjection,
  currentToolCard,
  canonicalRedactFieldsString,
} from './logic.ts'
import {
  findConversationRepo,
  listAuditExecutionsRepo,
  listAuditLogLinksRepo,
  listAuditMessageExecutionsRepo,
  listConversationsRepo,
  listMessagesRepo,
  listPendingApprovalsRepo,
  listReplayExecutionsRepo,
  listAuditExecutionClosureRepo,
} from './repo.ts'

export const JsonSchema = z.json()
type Json = z.output<typeof JsonSchema>

export function digestAiModelProjection(value: Json): string {
  return createHash('sha256').update(canonicalProjection(value)).digest('hex')
}

// HTTP 共享上下文保留完整 Layer；缺失部署策略时拒绝回放，避免降级为无脱敏。
export const currentAiEnv = Effect.gen(function* () {
  const env = yield* Effect.serviceOption(AiEnvService)
  if (Option.isNone(env)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '缺少 AI 外发策略配置' })
  }
  return env.value
})

export function redactHash(fields: ReadonlySet<string>) {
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

export type ToolExecution = ReplayEntry['execution']

type ReplayEntry = Effect.Success<ReturnType<typeof listReplayExecutionsRepo>>[number]

export function projectCreateExecution(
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

export const emptyReplayStats = () => ({
  total: 0,
  visible: 0,
  hidden: 0,
  permDenied: 0,
  scopeShrunk: 0,
  redactMismatch: 0,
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

// 当前有权访问也无法补齐旧快照生成时未记录的读取范围。
function capturedReads(row: Pick<ToolExecution, 'snapshotJson'>, required: readonly Permission[]) {
  const reads = snapshotReads.safeParse(row.snapshotJson).data?.requiredReadPermissions
  return required.every((permission) => reads?.includes(permission))
}

// 工作台与页面凭证由对话服务直接生成，其他查询必须仍有当前模块提供的回放规则。
function canReplayRead(
  registry: AiCapabilityRegistryShape,
  row: Pick<ToolExecution, 'toolName' | 'argsJson' | 'snapshotJson'>,
): boolean {
  switch (row.toolName) {
    case readLayout:
    case listComponents:
    case editLayout:
      return true
    case AI_PAGE_READ_TOOL: {
      const target = AiPageReadTargetSchema.safeParse(row.argsJson).data
      const page = target?.pathname && registry.getPage(target.pathname)
      const reads = snapshotReads.safeParse(row.snapshotJson).data?.requiredReadPermissions
      if (!page || !reads?.includes(page.permission)) {
        return false
      }
      return (
        target.field !== 'selection' ||
        (page.selectionPermission !== undefined && reads.includes(page.selectionPermission))
      )
    }
    default: {
      const tool = registry.getReadTool(row.toolName)
      if (!tool || tool.currentTurnOnly || tool.canReplayFilters?.(row.argsJson) === false) {
        return false
      }
      return !tool.fixedReadPermissions || capturedReads(row, tool.fixedReadPermissions)
    }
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
        !capturedReads(execution, readPermissions) ||
        !readPermissions.every((permission) => allowed.has(permission)) ||
        !targetVisible
      ) {
        continue
      }
    }
    if (
      !write &&
      (!canReplayBindings(actor, allowed, execution, mode.kind === 'audit') ||
        !canReplayRead(registry, execution))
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

export const replayExecutions = (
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

export const requireApprovalSources = Effect.fnUntraced(function* (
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

export const loadReplay = Effect.fnUntraced(function* (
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

export const loadChatHistory = Effect.fnUntraced(function* (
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
  const active =
    conversation.status === 'active' && conversation.departmentId === actor.departmentId
  const pending = active ? yield* listPendingApprovalsRepo(id, actor.id) : []
  const taskPreferences = active ? yield* currentTaskPreferences(conversation) : undefined
  const pendingIds = new Set(pending.map(({ execution }) => execution.id))
  const outcomes = (yield* listReplayExecutionsRepo(id, actor.id, approvalExecutionIds)).filter(
    ({ execution }) => execution.riskTier === 'write' && !pendingIds.has(execution.id),
  )
  const { decisions: visible } = yield* replayExecutions([...pending, ...outcomes], conversation)
  return {
    ...toConversation(conversation),
    ...(taskPreferences && { taskPreferences }),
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
          canReplayRead(registry, row) &&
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
      capturedReads(row, reads) &&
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
