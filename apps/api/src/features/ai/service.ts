import { Clock, Effect, Option, Exit } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { workbench, saveWorkbench } from '#features/dashboard/service'
import { noticeStatusAnswer } from '#features/notices/ai'
import { propose } from '#features/proposals/service'
import { legacyWriteBlocked } from '#http/ai-tools'
import { AiService } from '#infra/ai/ai.layer'
import { type AiEnv } from '#infra/ai/env'
import { CurrentAuditLogCollector } from '#infra/audit.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import {
  AiCapabilityRegistry,
  authorizeAiPageRead,
  AI_READ_TOOL_VERSION,
  AI_TARGET_CHANGED_MESSAGE,
} from '#shared/ai/capabilities'
import {
  type AiCreateFieldProjection,
  projectAiCreateCard,
  Unmasked,
} from '#shared/ai/field-projection'
import { noMemory, PersonalMemory } from '#shared/ai/memory'
import { redactSnapshotValues } from '#shared/ai/snapshot-projection'
import { matchesWriteTarget, proposalScope } from '#shared/ai/task-target'
import { publicProposal } from '#shared/ai/write-proposal'
import { StepContextProvider } from '#shared/context-provider'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction } from '#shared/data-scope/access'
import { resolveDataScope } from '#shared/data-scope/plan'
import { appError, type AppError } from '#shared/errors'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import {
  type ChangeAiMemory,
  type RenameAiConversationInput,
  AiExecutionSnapshotSchema,
  AiScopeSnapshotSchema,
  AiWriteProposalSchema,
  type Permission,
  type ProposedChange,
  isPermission,
  workbenchPermissions,
  workbenchCatalog,
  workbenchProps,
  AI_PAGE_READ_TOOL,
  type AiExecutionSnapshot,
  type AiActionableToolError,
  AiActionableToolErrorSchema,
  type AiRouteContext,
} from '@verluma/contract'

import {
  accessRequestInput,
  editLayout,
  matchesMenuRequest,
  matchesProposalTarget,
  statusRequestInput,
  type readLayout,
  type listComponents,
  type WorkbenchDraft,
} from './ai.logic.ts'
import {
  invalidChat,
  conflictChat,
  withCurrentAiAuthority,
  requireActiveConversation,
  type ChatRequest,
  acquirePreparedStream,
  assertCurrentAiTurn,
  type TurnPage,
  turnContext,
  type AiChatTurn,
} from './ai.service.ts'
import {
  redactAiFields,
  summarizeAiToolProjection,
  toConversation,
  toScopeSnapshot,
  canonicalProjection,
  currentToolCard,
  AI_TEXT_PROMPT,
  buildModelContextWindow,
  makeAiUserContext,
  AI_SNAPSHOT_PROJECTION_VERSION,
  type AiJson,
  AI_APPROVAL_TRANSITIONS,
} from './logic.ts'
import {
  JsonSchema,
  digestAiModelProjection,
  currentAiEnv,
  redactHash,
  allowedActions,
  type ToolExecution,
  projectCreateExecution,
  replayExecutions,
  requireApprovalSources,
  loadChatHistory,
} from './queries.ts'
import {
  deleteExpiredAiBatchRepo,
  listReplayExecutionsRepo,
  removeConversationRepo,
  renameConversationRepo,
  attachWorkbenchReceiptRepo,
  recordFailedToolRepo,
  insertPendingApprovalRepo,
  insertToolExecutionRepo,
  lockActiveConversationRepo,
  completeApprovalRepo,
  decideApprovalRepo,
  findApprovalRepo,
  startAiContinuationRepo,
} from './repo.ts'
export {
  digestAiModelProjection,
  allowedActions,
  listModels,
  listConversations,
  getConversation,
  listMessages,
  listAuditConversations,
  listAuditMessages,
  listAuditToolExecutions,
} from './queries.ts'
export {
  verifyAiSessionActive,
  withCurrentAiAuthority,
  predictMessage,
  assertCurrentAiTurn,
  prepareAiChat,
  type AiChatTurn,
  finishAiChat,
} from './ai.service.ts'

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
  if (
    !draft.complete ||
    !turn.definitions.some((tool) => tool.name === editLayout && tool.riskTier === 'preference') ||
    draft.edits.some((edit) => edit.op === 'removeHidden')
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
    // 歧义凭证也记录读权版本，避免回放时猜测已脱敏的筛选条件。
    argsJson: snapshotJson ? { toolVersion: AI_READ_TOOL_VERSION, input: {} } : {},
    ...(snapshotJson ? { snapshotJson } : {}),
    executionStatus: 'failed',
    approvalStatus: 'not_required',
  })
})

/** 用户明确指定制度前提时，模型跳过查询也不能解除限制。只交付核查进度，不输出检索词或引用。 */
export const checkTaskDocuments = Effect.fn('ai.checkTaskDocuments')(function* (
  turn: AiChatTurn,
  remainingMs = 5000,
) {
  yield* assertCurrentAiTurn(turn)
  const provider = yield* StepContextProvider
  const budgetMs = Math.min(5000, remainingMs, (yield* currentAiEnv).AI_STREAM_TIMEOUT_MS)
  const query = Array.from(turn.intent).slice(0, 256).join('')
  const result =
    provider && budgetMs > 0
      ? yield* provider.check({ query, budgetMs }).pipe(
          Effect.timeoutOrElse({ duration: budgetMs, orElse: () => Effect.succeed(null) }),
          Effect.catch(() => Effect.succeed(null)),
        )
      : null
  yield* withCurrentAiAuthority(assertCurrentAiTurn(turn))
  switch (result?.state) {
    case 'evidence':
      return result.generation && result.ref
        ? '已找到候选原文，请核对适用范围。'
        : '未取得可核对的原文。'
    case 'refuted':
      return '存在否定依据，不能按符合条件处理。'
    case 'partial':
      return '只找到部分依据，尚需补查。'
    case 'conflict':
      return '相关资料存在冲突，请核对适用版本。'
    case 'stale':
      return '资料已变化，请核对当前版本。'
    case 'unknown':
      return '未找到充分依据，无法据此判断是否允许。'
    case 'unavailable':
    case undefined:
      return '资料核对暂不可用，请人工核实。'
  }
})

/** 提案创建与用户改口争用同一会话锁，避免在取消事务之后发布迟到的操作卡。 */
export const proposeCurrentChange = Effect.fn('ai.proposeCurrentChange')(function* (
  turn: AiChatTurn,
  change: ProposedChange,
  callId: string,
) {
  const request = turn.proposalRequest
  if (
    !request ||
    turn.answerOnly ||
    turn.repeatedApproval ||
    request.forbidden?.includes(proposalScope(change)) ||
    !matchesProposalTarget(change, request.intent, turn.suppliedIds, turn.approvals)
  ) {
    return yield* conflictChat('本轮不可创建操作提案')
  }
  const actor = yield* CurrentActor
  return yield* (yield* DbService).withTransaction(
    Effect.gen(function* () {
      yield* lockActiveConversationRepo(turn.conversation.id, actor.id, actor.departmentId)
      yield* assertCurrentAiTurn(turn)
      return yield* propose(change, { source: 'embedded', callId, key: request.key })
    }),
  )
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
  if (
    name === 'diagnoseMenuAccess' &&
    !matchesMenuRequest(turn.intent, input, (yield* CurrentActor).id, turn.suppliedIds)
  ) {
    return yield* invalidChat('请明确要核实的成员和菜单')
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
  const checkNotice = name === 'getNoticeStatus'
  if (name === 'diagnoseUserAccess') {
    const expected = accessRequestInput(turn.intent, (yield* CurrentActor).id)
    if (!expected || canonicalProjection(expected) !== canonicalProjection(plan.args)) {
      return yield* invalidChat('请明确要核实的成员、用户记录和操作')
    }
  }
  const checkExport = name === 'getExportStatus'
  const bound = checkExport && turn.local === 'export' ? turn.exportTarget : undefined
  if (
    (checkNotice || checkExport) &&
    ((checkExport && !turn.checkExport) ||
      (!bound &&
        (turn.suppliedIds.length !== 1 ||
          statusRequestInput(turn.intent, name)?.id !== turn.suppliedIds[0])) ||
      z.object({ id: z.uuid() }).safeParse(plan.args).data?.id.toLowerCase() !==
        (bound ?? turn.suppliedIds[0]))
  ) {
    return yield* invalidChat(checkExport ? '请明确要核实的导出任务 ID' : '请明确要核实的公告 ID')
  }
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
        cardArgs: plan.cardArgs,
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
                toolVersion: AI_READ_TOOL_VERSION,
                input: snapshotJson.modelArgs,
              },
              resultSummary: summarizeAiToolProjection(snapshotJson.modelOutput),
              snapshotJson,
            }),
      })
      const { modelArgs, modelOutput } = snapshotJson
      return {
        card: currentToolCard(execution, snapshotJson.cardArgs, snapshotJson.cardResult),
        finalAnswer: checkNotice
          ? noticeStatusAnswer(modelOutput, turn.suppliedIds[0])
          : tool.finalAnswer?.(
              name === 'queryDocuments' ? snapshotJson.cardResult : modelOutput,
              modelArgs,
            ),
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

function parseToolInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
): Effect.Effect<z.output<S>, AppError> {
  const parsed = schema.safeParse(input)
  return parsed.success
    ? Effect.succeed(parsed.data)
    : appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
}

export const previewAiWriteTool = Effect.fn('ai.previewWriteTool')(function* (
  turn: AiChatTurn,
  name: string,
  input: unknown,
) {
  const request = yield* CurrentRequestContext
  const registry = yield* AiCapabilityRegistry
  const tool = registry.getWriteTool(name)
  if (
    legacyWriteBlocked(name) ||
    !tool ||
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
  const original = yield* parseToolInput(z.record(z.string(), JsonSchema), parsed)
  const proposalJson = yield* tool.buildProposal(original, {
    redactFields: turn.redactions,
    lock: false,
  })
  return { permissions, tool, original, proposalJson, request }
})

export const proposeAiWriteTool = Effect.fn('ai.proposeWriteTool')(function* (
  turn: AiChatTurn,
  name: string,
  input: unknown,
  callId: string,
  sourceExecutionIds: string[],
) {
  const actor = yield* CurrentActor
  const db = yield* DbService
  const { execution, tool, projection } = yield* db.withTransaction(
    Effect.gen(function* () {
      yield* lockActiveConversationRepo(turn.conversation.id, actor.id, actor.departmentId)
      const { permissions, tool, original, proposalJson, request } = yield* previewAiWriteTool(
        turn,
        name,
        input,
      )
      yield* assertCurrentAiTurn(turn)
      if (turn.answerOnly || !matchesWriteTarget(name, input, turn.intent)) {
        return yield* invalidChat('无法核实写操作的目标与字段')
      }
      const identity = yield* ledgerIdentity(turn, callId, permissions)
      const projection = tool.createFieldProjection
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
      const scope = tool.confirmationScope?.(actor, args)
      const now = yield* Clock.currentTimeMillis
      const execution = yield* insertPendingApprovalRepo(
        {
          ...identity,
          proposalJson,
          snapshotJson: scope
            ? {
                ...snapshotJson,
                confirmationScopeHash: digestAiModelProjection(toScopeSnapshot(scope)),
              }
            : snapshotJson,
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
        turn.chatSource?.source,
      )
      return { execution, tool, projection }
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
          // 回放允许当前权限覆盖旧快照。实际执行必须核对业务范围本身，避免用旧确认导出更多行。
          const scope = tool.confirmationScope?.(yield* CurrentActor, args)
          const liveHash = scope && digestAiModelProjection(toScopeSnapshot(scope))
          if (liveHash !== claimed.snapshotJson?.confirmationScopeHash) {
            return yield* conflictChat('业务范围已变化或无法复核，请重新确认')
          }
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
  // 续写只能陈述本次已提交的业务事实。创建草稿和受理异步任务没有后续发布或生成文件的凭证。
  const result =
    receipt.approvalStatus === 'rejected' && receipt.executionStatus === 'cancelled'
      ? '已拒绝本次操作，未执行。'
      : receipt.approvalStatus !== 'approved' || receipt.executionStatus !== 'succeeded'
        ? '尚未核实执行结果。'
        : !description
          ? '本次操作已执行。'
          : receipt.toolName === 'createNoticeDraft'
            ? '已按审批创建系统公告草稿，本次操作未发布公告。'
            : receipt.toolName === 'createExportJob'
              ? '已受理导出任务，请到任务列表核实文件生成和下载状态。'
              : '已按审批执行「' + description + '」。'
  const receiptAnswer = result + '请以本次审批回执为准。'
  const { redactions, runtimeContextBlock, sourcePathname } = yield* turnContext(options, env)
  const current = makeAiUserContext(
    `请简短说明以下审批结果。\n${receiptAnswer}`,
    runtimeContextBlock,
  )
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
    repeatedApproval: false,
    intent: '',
    chatSource: undefined,
    local: undefined,
    localReply: undefined,
    exportTarget: undefined,
    checkDocuments: false,
    checkNotice: false,
    checkMenu: false,
    checkAccess: false,
    checkExport: false,
    cancelPending: false,
    restriction: undefined,
    needsReceipt: true,
    receiptAnswer,
    model,
    reasoningEffort,
    approvals: false,
    suppliedIds: [],
    proposalRequest: undefined,
    dictTask: undefined,
    selectionTask: undefined,
    disableTask: undefined,
    formTask: undefined,
    formSource: undefined,
    navigationTaskId: undefined,
    pageBinding: undefined,
    reply: undefined,
    pointer: undefined,
    answerOnly: true,
    taskPreferences: undefined,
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
  } satisfies AiChatTurn & { receiptAnswer: string }
}, Effect.scoped)

const CLEANUP_BATCH_LIMIT = 1_000
const CLEANUP_MAX_BATCHES = 20

export const cleanupExpiredAiConversations = Effect.fn('ai.cleanupRetention')(function* () {
  const registry = yield* AiCapabilityRegistry
  const retentionDays = yield* registry.resolveRetentionDays()
  if (retentionDays === null) {
    yield* Effect.logWarning('AI 会话保留天数配置无效，已跳过会话和任务清理')
    return { retentionDays, deletedCount: 0 }
  }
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

export const getMemory = Effect.fn('ai.getMemory')(function* () {
  const port = yield* PersonalMemory
  return port ? yield* port.get : noMemory
})

export const changeMemory = Effect.fn('ai.changeMemory')(function* (input: ChangeAiMemory) {
  const port = yield* PersonalMemory
  if (!port) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '当前未安装个人记忆组件' })
  }
  return yield* port.change(input)
})
