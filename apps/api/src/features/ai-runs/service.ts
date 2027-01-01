import { randomUUID } from 'node:crypto'

import { tool } from 'ai'
import { Clock, Effect, Exit } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { taskCondition, taskRestriction, taskRuleSchema } from '#features/ai/ai.logic'
import { estimateAiTokens, measuredAiTokens } from '#features/ai/logic'
import {
  allowedActions,
  digestAiModelProjection,
  withCurrentAiAuthority,
  type AiChatTurn,
} from '#features/ai/service'
import { verifyDictCreation } from '#features/dicts/ai.service'
import { verifyNoticeCreation } from '#features/notices/ai.service'
import { newProposalsEnabled } from '#features/proposals/ports'
import { reconcileEmbeddedProposal, reviewProposal } from '#features/proposals/service'
import { AiService } from '#infra/ai/ai.layer'
import { AiEnvService } from '#infra/ai/env'
import { acquireAiStream } from '#infra/ai/quota'
import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { RedisService } from '#infra/redis.layer'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import {
  checkRequirement,
  closeCreation,
  closeUnsubmittedCreation,
  confirmCreation,
  readCreation,
  reserveCreation,
  validateLockedRequirement,
} from '#shared/ai/creation-receipt'
import {
  assessCreationReceipt,
  checkedReview,
  type CheckedReview,
} from '#shared/ai/task-requirements'
import { CreationReview } from '#shared/creation-binding'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { authorityDigest } from '#shared/proposal-digest'
import { CurrentRequestContext } from '#shared/request-context'
import {
  AiFormFieldsSchema,
  type AiTaskMessageSchema,
  type SetAiTaskPreferencesSchema,
  type FinishFormRunInputSchema,
  type AiFormViewSchema,
  DictTypeSchema,
  type AiRun,
  type ContinueAiRunInput,
  type StartAiRunInput,
} from '@verluma/contract'

import { taskPreferenceState, type TaskPreferenceState } from './ai.logic.ts'
import {
  formStateSchema,
  acceptReceipt,
  assessDictCreation,
  afterLookup,
  DICT_PAGE_TOOL,
  dictPageDescription,
  dictReview,
  noticeReview,
  goalSchema,
  goalLimit,
  readLimit,
  referenceLimit,
  resolveGoal,
  runStateSchema,
  unresolvedSave,
  type ChatSource,
  type FormState,
  type RunRead,
  type RunState,
  type SaveAttempt,
} from './logic.ts'
import { preferenceSession } from './queries.ts'
import {
  advanceRunRepo,
  insertRunRepo,
  latestTaskPreferenceRepo,
  lockPageRuleRepo,
  lockRunRepo,
  readTaskMessageRepo,
  renewTaskPreferenceRepo,
  reserveReferenceRepo,
  type RunRow,
} from './repo.ts'

const instructions = [
  '你是字典管理页助手。只调用一次 inspectDictionary 提取用户目标。不能执行保存或修改。',
  '目标是一个字典类型。沿用用户给出的完整编码和名称，订单状态的默认编码为 order_status。',
  '用户只要求查询时 prefill 为 false。编码不明确时传 null，不要猜测。',
].join('\n')
const capability = 'findDictTypeByCode'
const resultSchema = DictTypeSchema.pick({ id: true, code: true }).nullable()
const unavailable = () =>
  appError('INTERNAL_SERVER_ERROR', undefined, {
    message: '当前助手无法核对字典类型，请使用人工查询',
  })
const exhausted = () =>
  appError('CONFLICT', { resource: '助手任务' }, { message: '本次核对额度已用完，请手动查询' })
const conflict = () =>
  appError(
    'CONFLICT',
    { resource: '助手任务' },
    {
      message: '任务已过期、发生变化或回执不匹配，请重新发起',
    },
  )

export const reconcileProposal = Effect.fn('ai.reconcileProposal')(
  function* (input: z.infer<typeof AiTaskMessageSchema>) {
    const actor = yield* authorizeAction('ai:mutate')
    const { repeatOf } = yield* readTaskMessageRepo(input, actor)
    return yield* reconcileEmbeddedProposal(repeatOf ?? input.messageId)
  },
  (program) => withCurrentAiAuthority(program),
)

export const setTaskPreferences = Effect.fn('ai.setTaskPreferences')(function* (
  input: z.infer<typeof SetAiTaskPreferencesSchema>,
) {
  const db = yield* DbService
  return yield* db.withTransaction(
    withCurrentAiAuthority(
      Effect.gen(function* () {
        const actor = yield* authorizeAction('ai:use')
        const request = yield* CurrentRequestContext
        if (!request) {
          return yield* appError('UNAUTHORIZED')
        }
        const session = yield* preferenceSession
        const { sourceAt, modelId, egressPolicyId, preference } = yield* readTaskMessageRepo(
          input,
          actor,
          session,
        )
        const previous = taskPreferenceState.safeParse(preference?.state).data
        const owned = previous?.session === session ? preference : undefined
        const current = yield* latestTaskPreferenceRepo(input.conversationId, session, actor)
        const now = yield* currentInstant
        const renew =
          preference &&
          previous &&
          (previous.session !== session ||
            previous.modelId !== modelId ||
            previous.egressPolicyId !== egressPolicyId ||
            Temporal.Instant.compare(preference.expiresAt, now) <= 0)
        if (
          (current &&
            current.messageId !== input.messageId &&
            ((preference && !renew) ||
              taskPreferenceState.safeParse(current.preference.state).data?.preferences !==
                null)) ||
          (renew ? 0 : (preference?.version ?? 0)) !== input.version ||
          (renew ? undefined : preference?.callId) !== input.callId ||
          (preference && !renew ? previous?.session !== session : !input.preferences)
        ) {
          return yield* conflict()
        }
        const state: TaskPreferenceState = {
          type: 'taskPreferences',
          messageId: input.messageId,
          sourceAt: sourceAt.toString(),
          confirmedAt: now.toString(),
          session,
          modelId,
          egressPolicyId,
          preferences: input.preferences,
        }
        const callId = randomUUID()
        const row = owned
          ? renew
            ? yield* renewTaskPreferenceRepo(owned, state, callId, request.traceId)
            : yield* advanceRunRepo(owned, state, callId, digestAiModelProjection(input))
          : yield* insertRunRepo({
              id: preference ? randomUUID() : input.messageId,
              version: (preference?.version ?? 0) + 1,
              actorId: actor.id,
              departmentId: actor.departmentId,
              tabId: input.conversationId,
              viewVersion: 1,
              traceId: request.traceId,
              createdAt: now,
              expiresAt: now.add({ hours: 24 }),
              callId,
              state,
            })
        return { messageId: input.messageId, version: row.version, callId }
      }),
      'approval',
    ),
  )
})

// 限制在单次只读推理。模型只返回结构化建议，工具不提供执行函数。
const requestSuggestion = Effect.fn('ai.requestSuggestion')(function* (
  actorId: string,
  intent: string,
  spec: { instructions: string; name: string; description: string; schema: z.ZodObject },
) {
  const { instructions, name, description, schema } = spec
  const unavailable = () =>
    appError('INTERNAL_SERVER_ERROR', undefined, {
      message: '未能获取助手建议，请以管理台记录为准',
    })
  const ai = yield* AiService
  const env = yield* AiEnvService
  const model = ai.resolveModel()
  if (!model?.supportsTools) {
    return yield* unavailable()
  }
  const outputLimit = Math.min(512, model.maxOutputTokens)
  const messages = [{ role: 'user', content: intent }] as const
  const estimate =
    estimateAiTokens({
      instructions,
      messages,
      description,
      schema: z.toJSONSchema(schema, { io: 'input' }),
    }) + 192
  if (estimate > env.AI_CONTEXT_MAX_TOKENS || estimate + outputLimit > model.contextWindowTokens) {
    return yield* appError('VALIDATION_ERROR', undefined, { message: '目标过长，请精简后再试' })
  }
  const timeout = Math.min(60_000, env.AI_STREAM_TIMEOUT_MS)
  const started = yield* Clock.currentTimeMillis
  const quota = yield* Effect.acquireRelease(
    acquireAiStream(actorId, timeout, env.AI_DAILY_TOKEN_BUDGET, estimate + outputLimit),
    (handle) =>
      handle.release().pipe(Effect.catch(() => Effect.logWarning('无法释放助手任务配额'))),
  )
  yield* quota.reserveStep(0, estimate, outputLimit)
  let tokens = estimate + outputLimit
  let estimated = true
  let proposal: unknown
  const provider = { failed: false }
  const onError = () => {
    provider.failed = true
  }
  const request = Effect.tryPromise({
    try: async (signal) => {
      const stream = ai.generate({
        model,
        instructions,
        messages: [...messages],
        tools: {
          [name]: tool({ description, inputSchema: schema }),
        },
        reasoningEffort: 'off',
        signal,
        prepareStep: () => ({ maxOutputTokens: outputLimit }),
        stopWhen: () => true,
        onError,
        onStepEnd: ({ usage, toolCalls, finishReason }) => {
          const measured = measuredAiTokens.safeParse(usage)
          if (measured.success) {
            tokens = measured.data
            estimated = false
          }
          const call = toolCalls[0]
          if (
            finishReason === 'tool-calls' &&
            toolCalls.length === 1 &&
            call?.toolName === name &&
            !call.invalid &&
            !call.providerExecuted
          ) {
            proposal = call.input
          }
        },
      })
      await stream.consumeStream({ onError })
      signal.throwIfAborted()
    },
    catch: () => unavailable(),
  }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(unavailable()) }))
  // 断连时仍需结算。上游没有返回用量时保守计入预留量，不让取消成为绕过额度的途径。
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(restore(request))
      yield* quota.settleStep(0, tokens)
      if (Exit.isFailure(result)) {
        return yield* Effect.failCause(result.cause)
      }
    }),
  )
  if (provider.failed || !proposal) {
    return yield* unavailable()
  }
  const activeMs = Math.max(0, (yield* Clock.currentTimeMillis) - started)
  return {
    proposal,
    modelId: model.id,
    egressPolicyId: model.egressPolicyId,
    usage: { modelCalls: 1 as const, tokens, estimated, activeMs },
  }
}, Effect.scoped)

const nextSteps = {
  notice: '请在公告管理页核对草稿。已送审的公告改稿后需要重新送审。',
  item: '请在字典管理页按类型编码和回执中的实际值核对新增项。',
  disable: '请在用户管理页按回执中的账号 ID 核对停用状态。',
  waiting: '请稍后刷新回执查看生成进度，无需重复创建导出任务。',
  succeeded: '请点击「核权并下载」，下载时仍需具备当前权限。',
  failed: '请在导出中心核对任务失败原因。',
}
const recommendation = z.strictObject({
  next: z.enum(['notice', 'item', 'disable', 'waiting', 'succeeded', 'failed']),
})
export const explainProposal = Effect.fn('ai.explainProposal')(function* (id: string) {
  const actor = yield* authorizeAction('ai:use')
  const card = yield* reviewProposal(id)
  if (
    !newProposalsEnabled() ||
    card.source !== 'embedded' ||
    actor.id !== card.actorId ||
    !card.result ||
    Temporal.Instant.compare(yield* currentInstant, Temporal.Instant.from(card.expiresAt)) >= 0
  ) {
    return yield* conflict()
  }
  // 先领取续写次数，失败时也不自动重试。只出站操作类别与状态，永不发送差异和业务标识。
  const redis = yield* RedisService
  if ((yield* redis.incrWithExpire('ai:proposal:explain:' + card.id, 3600)) !== 1) {
    return yield* conflict()
  }
  const { proposal } = yield* requestSuggestion(
    actor.id,
    JSON.stringify({
      operation: card.result.kind,
      decision: card.state,
      jobStatus: card.jobStatus,
    }),
    {
      instructions:
        '根据已核实的回执只调用一次 suggestNext。公告改稿选 notice，字典新增选 item，账号停用选 disable。导出按文件状态选 succeeded 或 failed，其余选 waiting。',
      name: 'suggestNext',
      description: '建议下一步核对方式，不能执行业务。',
      schema: recommendation,
    },
  )
  const next = recommendation.safeParse(proposal).data?.next
  const current = yield* withCurrentAiAuthority(reviewProposal(id))
  if (
    current.version !== card.version ||
    current.state !== card.state ||
    current.jobStatus !== card.jobStatus ||
    current.result?.kind !== card.result.kind ||
    Temporal.Instant.compare(yield* currentInstant, current.expiresAt) >= 0
  ) {
    return yield* conflict()
  }
  const expected =
    card.result.kind !== 'export'
      ? card.result.kind
      : card.jobStatus === 'succeeded' || card.jobStatus === 'failed'
        ? card.jobStatus
        : 'waiting'
  if (next !== expected) {
    return yield* conflict()
  }
  return { hint: nextSteps[next] }
})

const runContext = Effect.fnUntraced(function* () {
  const actor = yield* authorizeAction('dict:read')
  const request = yield* CurrentRequestContext
  if (request?.authMode !== 'cookie' || !request.sessionId) {
    return yield* appError('UNAUTHORIZED')
  }
  const registry = yield* AiCapabilityRegistry
  const lookup = registry.getReadTool(capability)
  const allowed = yield* allowedActions(actor, ['dict:read', 'dict:write'])
  if (!lookup?.inputSchema(allowed)) {
    return yield* unavailable()
  }
  return {
    actor,
    session: digestAiModelProjection(request.sessionId),
    traceId: request.traceId,
    lookup,
    canDraft: allowed.has('dict:write'),
  }
})

type RunContext = Effect.Success<ReturnType<typeof runContext>>

const assertPageSource = Effect.fnUntraced(function* (
  source: ChatSource,
  actor: Pick<RunContext['actor'], 'id' | 'departmentId'>,
  target: 'dict' | 'notice' = 'dict',
) {
  const latest = yield* lockPageRuleRepo(source.conversationId, actor)
  const rule = taskRuleSchema.safeParse(latest).data
  if (
    !rule ||
    rule.source !== source.source ||
    rule.version !== source.version ||
    (rule.condition !== null &&
      (rule.condition !== 'document' || (rule.review !== 'both' && rule.review !== target)))
  ) {
    return yield* conflict()
  }
  return rule
})

// 查账不恢复或消耗原执行预算。额度按任务每分钟恢复，历史只留最后一次观察。
const checkReceiptWindow = Effect.fnUntraced(function* (window: RunState['receiptWindow']) {
  const now = yield* currentInstant
  const elapsed = window
    ? now.epochMilliseconds - Temporal.Instant.from(window.startedAt).epochMilliseconds
    : 0
  if (!window || elapsed >= 60_000) {
    return { startedAt: now.toString(), count: 1 }
  }
  if (window.count >= 12) {
    return yield* appError('RATE_LIMITED', {
      retryAfterSeconds: Math.ceil((60_000 - elapsed) / 1000),
    })
  }
  return { ...window, count: window.count + 1 }
})

const remainingExecutionMs = Effect.fnUntraced(function* (state: RunState) {
  const env = yield* AiEnvService
  return Math.min(state.activeLimitMs ?? 60_000, env.AI_STREAM_TIMEOUT_MS) - state.usage.activeMs
})

const readCode = Effect.fn('ai.readDictCode')(function* (
  context: RunContext,
  state: RunState,
  code: string,
  attempt?: SaveAttempt,
) {
  const remaining = yield* remainingExecutionMs(state)
  if (!attempt && (state.reads.length >= readLimit || remaining <= 0)) {
    return yield* exhausted()
  }
  const receiptWindow = attempt ? yield* checkReceiptWindow(state.receiptWindow) : undefined
  const plan = yield* Effect.try({
    try: () => context.lookup.parse({ code }),
    catch: () => unavailable(),
  })
  for (const action of new Set([plan.permission, ...plan.requiredReadPermissions])) {
    yield* authorizeAction(action)
  }
  const start = yield* Clock.currentTimeMillis
  // 已在持锁事务中，不能用会派生 Fiber 的 timeout 组合子包裹查询。
  const unregistered =
    state.confirmSave && attempt?.operationId && !attempt.runId && !attempt.legacy
  const result = resultSchema.safeParse(
    unregistered
      ? null
      : attempt
        ? yield* verifyDictCreation(
            code,
            Temporal.Instant.from(attempt.startedAt),
            attempt.operationId,
            attempt.runId,
          )
        : yield* plan.execute(),
  )
  if (!result.success || (result.data && result.data.code !== code)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '字典核对结果不匹配' })
  }
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - start)
  const read: RunRead = {
    tool: capability,
    version: 1,
    traceId: context.traceId,
    callId: randomUUID(),
    code,
    recordId: result.data?.id ?? null,
    goalVersion: attempt?.goalVersion ?? state.goalVersion,
    purpose: attempt ? 'creation' : 'occupancy',
    ...(attempt?.operationId && result.data && { receiptId: attempt.operationId }),
    observedAt: (yield* currentInstant).toString(),
    durationMs,
  }
  if (attempt) {
    return { read, advanced: { ...state, receiptWindow }, exceeded: false }
  }
  const advanced: RunState = {
    ...state,
    reads: [...state.reads, read],
    usage: { ...state.usage, activeMs: state.usage.activeMs + durationMs },
  }
  return { read, advanced, exceeded: durationMs > remaining }
})

function response(row: RunRow, state: RunState): AiRun {
  const last =
    state.saves.find((save) => save.goalVersion === state.goalVersion)?.lastCheck ??
    state.reads.findLast((read) => read.goalVersion === state.goalVersion)
  return {
    runId: row.id,
    version: row.version,
    callId: row.callId,
    tabId: row.tabId,
    viewVersion: row.viewVersion,
    expiresAt: row.expiresAt.toString(),
    progress: {
      goalVersion: state.goalVersion,
      remainingGoals: goalLimit - state.goalVersion,
      ...(state.reference?.required && {
        remainingReferences: referenceLimit - state.reference.checks,
        ...(state.reference.mandatory && { referenceRequired: true as const }),
      }),
      remainingReads: readLimit - state.reads.length,
      ...(last && { checkedAt: last.observedAt }),
      ...(state.action.type === 'draft' && {
        operationId: row.callId,
        confirmSave: state.confirmSave,
      }),
      ...(state.action.type === 'awaitSave' &&
        state.operationId && { operationId: state.operationId, confirmSave: state.confirmSave }),
      saves: state.saves.map(({ attemptId, code, goalVersion, status, lastCheck }) => ({
        ...(status === 'unknown' && lastCheck && { checkedAt: lastCheck.observedAt }),
        attemptId,
        code,
        goalVersion,
        status,
      })),
    },
    action: state.action,
  }
}

// 仅在实际产生新草稿的事务内占号。重放回执和查账不补签、不重置有效期。
const issueRun = Effect.fnUntraced(function* (row: RunRow, state: RunState) {
  if (state.confirmSave && state.action.type === 'draft') {
    yield* reserveCreation('dict', row.callId, row.id)
  }
  return response(row, state)
})

const lookupGoal = Effect.fnUntraced(function* (
  context: RunContext,
  state: RunState,
  code: string,
  name: string | null,
) {
  if (readLimit - state.reads.length < 2) {
    return yield* exhausted()
  }
  const { read, advanced, exceeded } = yield* readCode(context, state, code)
  const action = afterLookup(read, state.prefill && context.canDraft ? name : null)
  // 交付草稿前须为提交复核保留一次查阅额度。已命中记录只需打开。
  if (
    exceeded ||
    (action.type === 'draft' &&
      advanced.reference?.required &&
      (advanced.reference.checks >= referenceLimit || (yield* remainingExecutionMs(advanced)) <= 0))
  ) {
    return { ...advanced, action: { type: 'done' as const, result: 'exhausted' as const } }
  }
  if (action.type === 'draft' && !advanced.confirmSave) {
    if (advanced.conversationId && !advanced.chatSource) {
      return yield* conflict()
    }
    // 升级前的操作只能沿用自己的查账方式，不能把兼容资格带到新发的草稿。
    return {
      ...advanced,
      action,
      confirmSave: true as const,
      saves: advanced.saves.map((save) => (save.runId ? save : { ...save, legacy: true as const })),
    }
  }
  return { ...advanced, action }
})

function prepareGoal(context: RunContext, state: RunState, code: string, name: string | null) {
  if (!state.reference?.required) {
    return lookupGoal(context, state, code, name)
  }
  return Effect.succeed<RunState>({
    ...state,
    reference: {
      required: true,
      mandatory: state.reference.mandatory,
      checks: state.reference.checks,
    },
    action: { type: 'reference', code, name, status: 'pending' },
  })
}

const reconcileSave = Effect.fnUntraced(function* (
  context: RunContext,
  state: RunState,
  attemptId: string,
  id?: string,
) {
  const attempt = state.saves.find((item) => item.attemptId === attemptId)
  if (!attempt || attempt.status !== 'unknown') {
    return yield* conflict()
  }
  const { code } = attempt
  const { advanced, read } = yield* readCode(context, state, code, attempt)
  // 页面提供的 ID 只是本次候选。核实前不能记作原操作的固定 ID。
  const expected = id ?? (read.receiptId ? read.recordId : null)
  const verified =
    !!expected &&
    !assessDictCreation(
      { authorityHash: state.authorityHash, reads: [...state.reads, read] },
      attempt,
      expected,
    ).blocked
  const next: RunState = {
    ...advanced,
    saves: state.saves.map((item) =>
      item === attempt
        ? {
            ...item,
            lastCheck: read,
            recordId: verified ? expected : undefined,
            status: verified ? 'verified' : 'unknown',
          }
        : item,
    ),
    // 对账旧目标只更新其回执，不能覆盖后来目标的进度。
    action:
      attempt.goalVersion !== state.goalVersion
        ? state.action
        : {
            type: 'done',
            code,
            result: verified
              ? 'verified'
              : !attempt.operationId && read.recordId
                ? 'found'
                : 'unverified',
          },
  }
  return next
})

const checkPendingSave = Effect.fnUntraced(function* (
  context: RunContext,
  state: RunState,
  row: RunRow,
  id?: string,
) {
  const pending = unresolvedSave(state, row.callId)
  const attempt = pending.saves.find((item) => item.goalVersion === state.goalVersion)
  if (!attempt) {
    return yield* conflict()
  }
  return yield* reconcileSave(context, pending, attempt.attemptId, id)
})

const closeDictSave = Effect.fnUntraced(function* (
  context: RunContext,
  state: RunState,
  row: RunRow,
  attemptId: string,
) {
  const attempt = state.saves.find((item) => item.attemptId === attemptId)
  if (!attempt?.lastCheck || attempt.status !== 'unknown') {
    return yield* conflict()
  }
  // 复查与收口同持主体锁，先于此刻完成的操作仍按真实结果登记。
  const checked = yield* reconcileSave(context, state, attemptId)
  if (checked.saves.some((item) => item.attemptId === attemptId && item.status === 'verified')) {
    return checked
  }
  if (attempt.operationId) {
    yield* closeCreation('dict', attempt.operationId)
  }
  yield* (yield* AuditService).record('ai_run', {
    action: 'ai:reconcile-dict-save',
    resourceId: row.id,
    beforeSnapshot: { attemptId, status: 'unknown' },
    afterSnapshot: { attemptId, status: 'closed' },
  })
  const closed: RunState = {
    ...checked,
    saves: checked.saves.map((item) =>
      item.attemptId === attemptId ? { ...item, status: 'closed' } : item,
    ),
    action:
      attempt.goalVersion === state.goalVersion
        ? { type: 'done', code: attempt.code, result: 'closed' }
        : state.action,
  }
  return closed
})

export const startRun = Effect.fn('ai.startRun')(function* (input: StartAiRunInput) {
  const initial = yield* withCurrentAiAuthority(runContext())
  const condition = taskCondition(input.intent, 'dict')
  if (condition && condition !== 'document') {
    return yield* appError(
      'CONFLICT',
      { resource: '助手任务' },
      { message: taskRestriction(condition) },
    )
  }
  const { proposal, ...metadata } = yield* requestSuggestion(initial.actor.id, input.intent, {
    instructions,
    name: DICT_PAGE_TOOL,
    description: dictPageDescription,
    schema: goalSchema,
  })
  const goal = resolveGoal(input.intent, proposal)
  if (!goal) {
    return yield* unavailable()
  }
  return yield* createPageRun(input, goal, metadata)
})

/** 聊天的工具请求已由本轮模型生成、结算，页面不得再次发起推理或重传消息历史。 */
export const startChatRun = Effect.fn('ai.startChatRun')(function* (
  turn: AiChatTurn,
  proposal: unknown,
  usage: Omit<RunState['usage'], 'activeMs'>,
) {
  const input = turn.dictTask
  if (!input || !turn.definitions.some(({ name }) => name === DICT_PAGE_TOOL)) {
    return yield* unavailable()
  }
  if (!turn.chatSource || turn.chatSource.conversationId !== turn.conversation.id) {
    return yield* conflict()
  }
  const goal = resolveGoal(input.intent, proposal)
  if (!goal) {
    return yield* unavailable()
  }
  return yield* createPageRun(input, goal, {
    conversationId: turn.conversation.id,
    chatSource: turn.chatSource,
    modelId: turn.model.id,
    egressPolicyId: turn.model.egressPolicyId,
    usage: { ...usage, activeMs: Math.max(0, (yield* Clock.currentTimeMillis) - turn.started) },
  })
})

const createPageRun = Effect.fnUntraced(function* (
  input: StartAiRunInput,
  goal: NonNullable<ReturnType<typeof resolveGoal>>,
  metadata: Pick<
    RunState,
    'modelId' | 'egressPolicyId' | 'conversationId' | 'chatSource' | 'usage'
  >,
) {
  // 推理期间可能已经退出登录、变更角色或切换部门，实际读取前重新核对。
  const env = yield* AiEnvService
  const activeLimitMs = metadata.conversationId
    ? env.AI_STREAM_TIMEOUT_MS
    : Math.min(60_000, env.AI_STREAM_TIMEOUT_MS)
  if (metadata.usage.activeMs >= activeLimitMs) {
    return yield* exhausted()
  }
  const db = yield* DbService
  return yield* db.withTransaction(
    withCurrentAiAuthority(
      Effect.gen(function* () {
        const context = yield* runContext()
        const source =
          metadata.chatSource && (yield* assertPageSource(metadata.chatSource, context.actor))
        const condition = taskCondition(input.intent, 'dict')
        if (condition && condition !== 'document') {
          return yield* conflict()
        }
        const prefill = goal.prefill && context.canDraft
        // 聊天还可能继承早前的明确要求。独立助手的勾选项只可增加核对步骤。
        const mandatory =
          source?.condition === 'document' ||
          condition === 'document' ||
          (!!metadata.chatSource && !!input.requireReference)
        let state: RunState = {
          authorityHash: authorityDigest(context.actor),
          session: context.session,
          goalVersion: 1,
          goalStartedAt: (yield* currentInstant).toString(),
          confirmSave: true,
          ...((mandatory || input.requireReference) && {
            reference: {
              required: true,
              checks: 0,
              ...(mandatory && { mandatory: true as const }),
            },
          }),
          saves: [],
          ...metadata,
          activeLimitMs,
          prefill,
          action: {
            type: 'clarify',
            ...(goal.code && { code: goal.code }),
            ...(goal.name && { name: goal.name }),
          },
          reads: [],
        }
        if (goal.code && (!prefill || goal.name)) {
          state = yield* prepareGoal(context, state, goal.code, goal.name)
        }
        if (!runStateSchema.safeParse(state).success) {
          return yield* unavailable()
        }
        const now = yield* currentInstant
        const row = yield* insertRunRepo({
          actorId: context.actor.id,
          departmentId: context.actor.departmentId,
          tabId: input.tabId,
          viewVersion: input.viewVersion,
          callId: randomUUID(),
          traceId: context.traceId,
          createdAt: now,
          expiresAt: now.add({ minutes: 15 }),
          state,
        })
        return yield* issueRun(row, state)
      }),
      'approval',
    ),
  )
})

const lockDictRun = Effect.fnUntraced(function* (input: ContinueAiRunInput) {
  const context = yield* runContext()
  const row = yield* lockRunRepo(input, context.actor.id, context.actor.departmentId)
  const parsed = runStateSchema.safeParse(row.state)
  if (!parsed.success) {
    return yield* conflict()
  }
  const state = parsed.data
  if (
    state.saves.some(
      (save) =>
        (save.runId && save.runId !== row.id) ||
        (save.legacy && save.goalVersion >= state.goalVersion),
    )
  ) {
    return yield* conflict()
  }
  const { receipt } = input
  const pending = state.saves.some((save) => save.status === 'unknown')
  // 旧页面可能在 drafted 回执前完成保存，取消不能覆盖已存在的原操作号收据。
  const stopping = receipt.type === 'cancelled' || receipt.type === 'blocked'
  const earlySave =
    !state.confirmSave &&
    stopping &&
    state.action.type === 'draft' &&
    (receipt.operationId === row.callId || !!(yield* readCreation('dict', row.callId)))
  const settle =
    earlySave ||
    (receipt.type === 'resume' &&
      (pending ||
        state.action.type === 'awaitSave' ||
        (state.action.type === 'draft' && receipt.operationId === row.callId) ||
        (state.action.type === 'done' && state.saves.length > 0))) ||
    receipt.type === 'reconcile' ||
    receipt.type === 'closeUnverified' ||
    receipt.type === 'saved' ||
    receipt.type === 'saveUnknown' ||
    (stopping && (pending || state.action.type === 'awaitSave'))
  const expired = Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0
  if (expired && !settle) {
    return yield* conflict()
  }
  if (state.action.type === 'draft' || state.action.type === 'awaitSave' || settle || pending) {
    yield* authorizeAction('dict:write')
  }
  // 先按动作复验，缺权仍返回 403。身份发生变化时连幂等回执也不可回放。
  const currentModel = (yield* AiService).resolveModel(state.modelId)
  if (
    state.authorityHash !== authorityDigest(context.actor) ||
    state.session !== context.session ||
    !currentModel?.supportsTools ||
    currentModel.egressPolicyId !== state.egressPolicyId
  ) {
    return yield* conflict()
  }
  return { context, row, state, settle, expired, earlySave }
})

const registerDictSave = Effect.fnUntraced(function* (
  row: RunRow,
  state: RunState,
  receipt: Extract<ContinueAiRunInput['receipt'], { type: 'submitting' }>,
  hash: string,
) {
  const checked = state.reference?.required
    ? checkedReview.safeParse(state.reference.checked).data
    : undefined
  if (state.reference?.required && !checked) {
    return yield* conflict()
  }
  yield* confirmCreation(
    'dict',
    receipt.operationId,
    row.id,
    receipt.values,
    row.expiresAt,
    'ai:use',
    checked && { generation: checked.generation, proof: checked.proof },
  )
  const pending = unresolvedSave(state, row.callId)
  const next: RunState = {
    ...pending,
    previousCallId: row.callId,
    saves: pending.saves.map((save) =>
      save.goalVersion === state.goalVersion ? { ...save, runId: row.id } : save,
    ),
  }
  return response(yield* advanceRunRepo(row, next, randomUUID(), hash), next)
})

const reviewReference = Effect.fn('ai.reviewDictReference')(function* (input: ContinueAiRunInput) {
  const db = yield* DbService
  const hash = digestAiModelProjection(input)
  const confirming = input.receipt.type === 'confirmReference'
  const submitting = input.receipt.type === 'submitting' ? input.receipt : undefined
  const reserved = yield* db.withTransaction(
    withCurrentAiAuthority(
      Effect.gen(function* () {
        const { context, state, row } = yield* lockDictRun(input)
        if (row.lastReceiptHash === hash) {
          return { type: 'ready' as const, run: response(row, state) }
        }
        if (row.version !== input.version || row.callId !== input.callId) {
          return yield* conflict()
        }
        if (state.chatSource) {
          yield* assertPageSource(state.chatSource, context.actor)
        }
        const { reference, action } = state
        if (submitting) {
          if (
            !state.confirmSave ||
            state.chatSource?.conversationId !== state.conversationId ||
            acceptReceipt(action, submitting).kind !== 'submit' ||
            state.operationId !== submitting.operationId ||
            state.saves.some((save) => save.goalVersion === state.goalVersion)
          ) {
            return yield* conflict()
          }
          if (!reference?.required) {
            return {
              type: 'ready' as const,
              run: yield* registerDictSave(row, state, submitting, hash),
            }
          }
        }
        const now = yield* currentInstant
        // 等待保存时只用当初核对的目标重建查询，不把用户修改过的表单发给资料服务。
        const target = submitting
          ? action.type === 'awaitSave' && reference?.generation && reference.name
            ? { code: action.code, name: reference.name }
            : undefined
          : action.type === 'reference'
            ? action
            : undefined
        if (
          !reference?.required ||
          !target ||
          (reference.reservation &&
            Temporal.Instant.compare(reference.reservation.until, now) > 0) ||
          (confirming &&
            (action.type !== 'reference' || action.status !== 'evidence' || !reference.generation))
        ) {
          return yield* conflict()
        }
        const budgetMs = Math.min(5000, yield* remainingExecutionMs(state))
        if (reference.checks >= referenceLimit || budgetMs <= 0) {
          return yield* exhausted()
        }
        const id = randomUUID()
        const reservation = { id, until: now.add({ milliseconds: budgetMs }).toString() }
        yield* reserveReferenceRepo(row, {
          ...state,
          reference: { ...reference, checks: reference.checks + 1, reservation },
          usage: { ...state.usage, activeMs: state.usage.activeMs + budgetMs },
        })
        return {
          type: 'reserved' as const,
          id,
          budgetMs,
          code: target.code,
          name: target.name,
          requirement: dictReview(target.code, target.name, state.goalVersion),
          previous:
            (confirming || submitting) && reference.generation
              ? { generation: reference.generation, checked: reference.checked }
              : undefined,
        }
      }),
      'approval',
    ),
  )
  if (reserved.type === 'ready') {
    return reserved.run
  }

  // 检索可能跨进程。等待期间不持有身份、会话或任务锁，返回后再确认请求仍属于当前目标。
  const started = yield* Clock.currentTimeMillis
  const { requirement, budgetMs, previous } = reserved
  const result = yield* withCurrentAiAuthority(checkRequirement(requirement, budgetMs, previous))
  const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - started)

  return yield* db.withTransaction(
    withCurrentAiAuthority(
      Effect.gen(function* () {
        const { context, row, state } = yield* lockDictRun(input)
        const { action, reference } = state
        if (
          row.version !== input.version ||
          row.callId !== input.callId ||
          action.type !== (submitting ? 'awaitSave' : 'reference') ||
          action.code !== reserved.code ||
          reference?.reservation?.id !== reserved.id
        ) {
          return yield* conflict()
        }
        if (state.chatSource) {
          yield* assertPageSource(state.chatSource, context.actor)
        }
        const withinBudget =
          elapsed <= budgetMs &&
          Temporal.Instant.compare(reference.reservation.until, yield* currentInstant) > 0
        const reading = withinBudget && result.state === 'evidence' ? result : undefined
        const status =
          !withinBudget || (submitting && reading && !reading.checked.proof)
            ? 'unavailable'
            : result.state
        const next: RunState = {
          ...state,
          previousCallId: row.callId,
          reference: {
            checks: reference.checks,
            required: true,
            mandatory: reference.mandatory,
            name: reserved.name,
            generation: status === 'evidence' ? reading?.generation : undefined,
            checked: status === 'evidence' ? reading?.checked : undefined,
          },
          usage: { ...state.usage, activeMs: state.usage.activeMs - budgetMs + elapsed },
        }
        if (submitting && status === 'evidence') {
          return yield* registerDictSave(row, next, submitting, hash)
        }
        // 未能复核时留在资料步骤。保留旧操作号仅用于登记响应丢失后的原游标恢复。
        next.action = { type: 'reference', code: reserved.code, name: reserved.name, status }
        const advance =
          confirming && status === 'evidence'
            ? yield* lookupGoal(
                context,
                { ...next, operationId: undefined },
                reserved.code,
                reserved.name,
              )
            : next
        const updated = yield* advanceRunRepo(row, advance, randomUUID(), hash)
        return {
          ...(yield* issueRun(updated, advance)),
          ...(!confirming &&
            status === 'evidence' &&
            reading && {
              transientReference: reading.refs[0],
              ...(reading.refs.length > 1 && { transientReferences: reading.refs }),
            }),
        }
      }),
      'approval',
    ),
  )
})

export const continueRun = Effect.fn('ai.continueRun')(function* (input: ContinueAiRunInput) {
  if (
    input.receipt.type === 'inspectReference' ||
    input.receipt.type === 'confirmReference' ||
    input.receipt.type === 'submitting'
  ) {
    return yield* reviewReference(input)
  }
  const db = yield* DbService
  const hash = digestAiModelProjection(input)
  return yield* db.withTransaction(
    withCurrentAiAuthority(
      Effect.gen(function* () {
        const { context, row, state, settle, expired, earlySave } = yield* lockDictRun(input)
        if (row.lastReceiptHash === hash) {
          return response(row, state)
        }
        // 刷新时上一份回执可能已经提交但响应丢失。仅允许直接前驱查询现状，不重发原动作。
        const lostResponse =
          input.receipt.type === 'resume' &&
          row.version === input.version + 1 &&
          state.previousCallId === input.callId
        if (!lostResponse && (row.version !== input.version || row.callId !== input.callId)) {
          return yield* conflict()
        }
        const awaitingReconciliation = state.saves.some((save) => save.status === 'unknown')
        if (input.receipt.type === 'resume' && input.receipt.operationId) {
          const operationId = input.receipt.operationId
          if (
            operationId !== state.operationId &&
            !(state.action.type === 'draft' && operationId === row.callId) &&
            !state.saves.some((save) => save.operationId === operationId)
          ) {
            return yield* conflict()
          }
        }
        if (
          state.action.type === 'done' &&
          (lostResponse || (input.receipt.type === 'resume' && awaitingReconciliation))
        ) {
          return response(row, state)
        }
        const resumeOverBudget =
          input.receipt.type === 'resume' &&
          (state.reads.length >= readLimit || (yield* remainingExecutionMs(state)) <= 0)
        if (resumeOverBudget && state.action.type === 'clarify' && !awaitingReconciliation) {
          return yield* exhausted()
        }
        if (
          (input.receipt.type === 'blocked' || input.receipt.type === 'cancelled') &&
          input.receipt.operationId &&
          input.receipt.operationId !==
            (state.action.type === 'draft' ? row.callId : state.operationId)
        ) {
          return yield* conflict()
        }
        // 新目标已过期或执行额度耗尽时，旧操作必须仍能恢复查账，不能重开页面动作。
        const onlyRecover =
          (expired || resumeOverBudget) &&
          awaitingReconciliation &&
          input.receipt.type === 'resume' &&
          state.action.type !== 'awaitSave' &&
          !(state.action.type === 'draft' && input.receipt.operationId === row.callId)
        const event = acceptReceipt(
          state.action,
          earlySave
            ? { type: 'resume', operationId: row.callId }
            : onlyRecover
              ? { type: 'blocked' }
              : input.receipt,
        )
        if (
          state.reference?.mandatory &&
          (input.receipt.type === 'waiveReference' || input.receipt.type === 'confirmWaiver')
        ) {
          return yield* conflict()
        }
        if (
          input.receipt.type === 'drafted' &&
          input.receipt.operationId &&
          input.receipt.operationId !== row.callId
        ) {
          return yield* conflict()
        }
        const next = yield* match(event)
          .with({ kind: 'reject' }, { kind: 'submit' }, () => Effect.fail(conflict()))
          .with(
            { kind: 'discard' },
            Effect.fnUntraced(function* ({ operationId }) {
              if (
                operationId !== state.operationId ||
                state.saves.some((save) => save.goalVersion === state.goalVersion) ||
                (yield* readCreation('dict', operationId))
              ) {
                return yield* conflict()
              }
              yield* closeCreation('dict', operationId)
              return { ...state, action: { type: 'done', result: 'cancelled' } } as const
            }),
          )
          .with({ kind: 'close' }, ({ attemptId }) => closeDictSave(context, state, row, attemptId))
          .with({ kind: 'advance' }, ({ action }) => {
            if (
              state.action.type !== 'open' ||
              action.type !== 'done' ||
              action.result !== 'opened'
            ) {
              return Effect.succeed({
                ...state,
                action,
                ...(input.receipt.type === 'drafted' && { operationId: input.receipt.operationId }),
              })
            }
            const { id, code } = state.action
            return readCode(context, state, code).pipe(
              Effect.map(({ read, advanced, exceeded }): RunState => ({
                ...advanced,
                action: {
                  type: 'done',
                  code,
                  result: exceeded ? 'exhausted' : read.recordId === id ? 'opened' : 'unverified',
                },
              })),
            )
          })
          .with({ kind: 'lookup' }, ({ code, name }) => prepareGoal(context, state, code, name))
          .with({ kind: 'waive' }, ({ code, name }) =>
            lookupGoal(
              context,
              {
                ...state,
                reference: { checks: state.reference?.checks ?? 0, required: false },
              },
              code,
              name,
            ),
          )
          .with(
            { kind: 'replace' },
            Effect.fnUntraced(function* ({ code, name, prefill }) {
              const previous = unresolvedSave(state, row.callId)
              if (
                (state.action.type === 'done' && !awaitingReconciliation) ||
                previous.saves.some((save) => save.code === code && save.status === 'unknown')
              ) {
                return yield* conflict()
              }
              if (state.goalVersion >= goalLimit || readLimit - state.reads.length < 2) {
                return yield* exhausted()
              }
              if (prefill) {
                yield* authorizeAction('dict:write')
              }
              return yield* prepareGoal(
                context,
                {
                  ...previous,
                  // 放弃核对只对原目标有效，已用掉的查阅额度仍累计。
                  reference: previous.reference && {
                    required: true,
                    mandatory: previous.reference.mandatory,
                    checks: previous.reference.checks,
                  },
                  operationId: undefined,
                  goalVersion: state.goalVersion + 1,
                  goalStartedAt: (yield* currentInstant).toString(),
                  prefill,
                },
                code,
                name,
              )
            }),
          )
          .with({ kind: 'uncertain' }, ({ code }) =>
            Effect.succeed<RunState>({
              ...unresolvedSave(state, row.callId),
              action: { type: 'done', code, result: 'unverified' },
            }),
          )
          .with({ kind: 'reconcile' }, ({ attemptId, id }) =>
            reconcileSave(context, state, attemptId, id),
          )
          .with({ kind: 'recheck' }, ({ code }) => {
            // 浏览器可能在预填回执送达前已人工保存。恢复时只能核查原操作，不能重新触发预填。
            const operationId = earlySave
              ? row.callId
              : input.receipt.type === 'resume' && input.receipt.operationId
            if (operationId) {
              if (state.action.type === 'draft' && operationId === row.callId) {
                const pending = unresolvedSave(
                  {
                    ...state,
                    operationId,
                    action: { type: 'awaitSave', code },
                  },
                  row.callId,
                )
                return reconcileSave(context, pending, row.callId)
              }
              if (state.action.type !== 'awaitSave' || operationId !== state.operationId) {
                return Effect.fail(conflict())
              }
              return checkPendingSave(context, state, row)
            }
            if (state.action.type === 'awaitSave') {
              return checkPendingSave(context, state, row)
            }
            return readCode(context, state, code).pipe(
              Effect.map(({ read, advanced, exceeded }): RunState => ({
                ...advanced,
                action: {
                  type: 'done',
                  code,
                  result: exceeded ? 'exhausted' : read.recordId ? 'found' : 'notFound',
                },
              })),
            )
          })
          .with({ kind: 'verify' }, ({ id }) => checkPendingSave(context, state, row, id))
          .exhaustive()
        const updated = yield* advanceRunRepo(
          row,
          { ...next, previousCallId: row.callId },
          randomUUID(),
          hash,
          settle ? 'settle' : 'execute',
        )
        return yield* issueRun(updated, next)
      }),
      'approval',
    ),
  )
})

// 仅页面获取预填内容，模型没有保存入口。回执必须回到登记过的页面及当前登录会话。
const formContext = Effect.fnUntraced(function* (pathname: string) {
  const page = (yield* AiCapabilityRegistry).getPage(pathname)
  const request = yield* CurrentRequestContext
  if (!page?.form || request?.authMode !== 'cookie' || !request.sessionId) {
    return yield* conflict()
  }
  const actor = yield* authorizeAction(page.permission)
  yield* authorizeAction(page.form.permission)
  return {
    actor,
    form: page.form,
    traceId: request.traceId,
    session: digestAiModelProjection([request.sessionId, authorityDigest(actor)]),
  }
})
type FormView = z.infer<typeof AiFormViewSchema> & { pathname: string }

export const startFormRun = Effect.fn('ai.startFormRun')(function* (
  { requireReference, ...view }: FormView & { requireReference?: true },
  raw: unknown,
  chatSource?: ChatSource,
  budget?: { budgetMs: number },
) {
  if (!requireReference) {
    return yield* issueFormRun(view, raw, chatSource)
  }
  if (view.pathname !== '/system/notices' || !chatSource) {
    return yield* conflict()
  }
  // 查资料时不持有业务锁。只有原任务、当前权限和证据边界仍匹配，才交接给原页面。
  const budgetMs = Math.min(5000, budget?.budgetMs ?? 5000)
  const result = yield* withCurrentAiAuthority(
    Effect.gen(function* () {
      const { actor } = yield* formContext(view.pathname)
      const rule = yield* (yield* DbService).withTransaction(
        assertPageSource(chatSource, actor, 'notice'),
      )
      if (rule.condition !== 'document') {
        return yield* conflict()
      }
      return yield* checkRequirement(noticeReview(chatSource.version), budgetMs)
    }),
  )
  if (result.state !== 'evidence' || !result.checked.proof) {
    return yield* appError(
      'CONFLICT',
      { resource: '公告依据' },
      {
        message: '未取得可复核的公告草稿规范，请核对适用资料后重新发起。',
      },
    )
  }
  return yield* issueFormRun(
    view,
    raw,
    chatSource,
    { ...result.checked, proof: result.checked.proof },
    result.refs,
  )
})

const issueFormRun = Effect.fnUntraced(
  function* (
    view: FormView,
    raw: unknown,
    chatSource?: ChatSource,
    checked?: CheckedReview,
    transientReferences?: string[],
  ) {
    const { actor, session, traceId, form } = yield* formContext(view.pathname)
    const parsed = form.schema.safeParse(raw)
    if (!parsed.success) {
      return yield* appError('VALIDATION_ERROR')
    }
    const fields = AiFormFieldsSchema.safeParse(yield* form.prepare(parsed.data)).data
    if (!fields) {
      return yield* conflict()
    }
    const operationId = view.pathname === '/system/notices' ? randomUUID() : undefined
    if (chatSource) {
      const rule = yield* assertPageSource(chatSource, actor, 'notice')
      if (rule.condition !== (checked ? 'document' : null)) {
        return yield* conflict()
      }
    } else if (operationId) {
      return yield* conflict()
    }
    const now = yield* currentInstant
    const row = yield* insertRunRepo({
      actorId: actor.id,
      departmentId: actor.departmentId,
      traceId,
      tabId: view.tabId,
      viewVersion: view.viewVersion,
      callId: randomUUID(),
      createdAt: now,
      expiresAt: now.add({ minutes: 15 }),
      state: {
        type: 'pageForm',
        checked,
        chatSource,
        operationId,
        session,
        pathname: view.pathname,
        draftRevision: view.draftRevision,
        // 公告只按原操作收据核实，预填内容仅交给原页面。
        fields: operationId ? {} : fields,
        result: 'waiting',
      },
    })
    if (operationId) {
      yield* reserveCreation('notice', operationId, row.id)
    }
    return {
      ...view,
      runId: row.id,
      expiresAt: row.expiresAt.toString(),
      fields,
      operationId,
      ...(transientReferences && { transientReferences }),
    }
  },
  (program) =>
    Effect.flatMap(DbService, (db) =>
      db.withTransaction(withCurrentAiAuthority(program, 'approval')),
    ),
)

type FormReceipt = z.infer<typeof FinishFormRunInputSchema>['receipt']

const checkNoticeSave = Effect.fnUntraced(function* (
  row: RunRow,
  state: FormState,
  receipt: FormReceipt,
  hash: string,
) {
  const { operationId } = state
  if (state.result === 'notSubmitted') {
    if (receipt.type !== 'resume') {
      return yield* conflict()
    }
    return { result: state.result }
  }
  if (state.result === 'waiting' && receipt.type === 'resume' && !state.submitted) {
    if (Temporal.Instant.compare(row.expiresAt, yield* currentInstant) > 0) {
      return { result: state.result }
    }
    if (!operationId) {
      return yield* conflict()
    }
    if (yield* closeUnsubmittedCreation('notice', operationId)) {
      yield* (yield* AuditService).record('ai_run', {
        action: 'ai:reconcile-notice-save',
        resourceId: row.id,
        beforeSnapshot: { operationId, status: 'waiting' },
        afterSnapshot: { operationId, status: 'notSubmitted' },
      })
      yield* advanceRunRepo(
        row,
        { ...state, fields: {}, result: 'notSubmitted' },
        randomUUID(),
        hash,
        'settle',
      )
      return { result: 'notSubmitted' } as const
    }
    // 任一账本有记录时按未明操作处理，不能推断登记请求从未送达。
  }
  if (receipt.type === 'submitting') {
    if (!operationId || receipt.operationId !== operationId) {
      return yield* conflict()
    }
    if (state.result === 'submitting' && row.lastReceiptHash === hash) {
      return { result: state.result }
    }
    if (
      !state.chatSource ||
      state.result !== 'waiting' ||
      Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0
    ) {
      return yield* conflict()
    }
    const rule = yield* assertPageSource(
      state.chatSource,
      {
        id: row.actorId,
        departmentId: row.departmentId,
      },
      'notice',
    )
    const { checked } = state
    if (
      rule.condition !== (checked ? 'document' : null) ||
      !!checked !== !!receipt.confirmedReference
    ) {
      return yield* conflict()
    }
    if (
      checked &&
      !(yield* validateLockedRequirement(noticeReview(state.chatSource.version), checked))
    ) {
      yield* closeCreation('notice', operationId)
      yield* advanceRunRepo(row, { ...state, fields: {}, result: 'blocked' }, randomUUID(), hash)
      return { result: 'blocked' } as const
    }
    yield* confirmCreation(
      'notice',
      operationId,
      row.id,
      receipt.values,
      row.expiresAt,
      'ai:use',
      checked && { generation: checked.generation, proof: checked.proof },
    )
    yield* advanceRunRepo(
      row,
      {
        ...state,
        fields: {},
        result: 'submitting',
        submitted: true,
      },
      randomUUID(),
      hash,
    )
    return { result: 'submitting' } as const
  }
  if (state.result === 'closed') {
    if (receipt.type !== 'resume' && row.lastReceiptHash !== hash) {
      return yield* conflict()
    }
    return { result: state.result }
  }
  if (state.result === 'verified' && receipt.type !== 'resume' && row.lastReceiptHash !== hash) {
    return yield* conflict()
  }
  if (
    receipt.type === 'closeUnverified' &&
    (state.result !== 'unverified' || !operationId || operationId !== receipt.operationId)
  ) {
    return yield* conflict()
  }
  const receiptWindow = yield* checkReceiptWindow(state.receiptWindow)
  const draft =
    operationId && state.submitted
      ? yield* verifyNoticeCreation(operationId, row.id, row.createdAt)
      : null
  // 页面回传的 ID、版本与正文只供当次比对，下一次查询仍从原操作号取证。
  const matches =
    draft &&
    (receipt.type !== 'saved' ||
      (receipt.id === draft.id &&
        Temporal.Instant.compare(receipt.updatedAt, draft.updatedAt) === 0 &&
        receipt.values.title === draft.title &&
        receipt.values.content === draft.content))
  const at = (yield* currentInstant).toString()
  const frame = {
    subject: row.actorId,
    scope: row.id,
    goalVersion: state.chatSource?.version ?? 1,
    at,
  }
  const verified = !assessCreationReceipt(
    { ...frame, checked: ['createdByActor', 'operation'] },
    draft && operationId
      ? [
          {
            ...frame,
            id: draft.id,
            kind: 'observation',
            needId: 'createdByActor',
            condition: 'createdByActor',
            verdict: matches ? 'supports' : 'refutes',
            precision: 'exact',
            observedAt: at,
          },
          {
            ...frame,
            id: operationId,
            kind: 'receipt',
            needId: 'operation',
            condition: 'operation',
            verdict: 'supports',
            precision: 'exact',
            observedAt: at,
          },
        ]
      : [],
  ).blocked
  let result: FormState['result'] = verified ? 'verified' : 'unverified'
  if (!verified && receipt.type === 'closeUnverified') {
    yield* closeCreation('notice', receipt.operationId)
    yield* (yield* AuditService).record('ai_run', {
      action: 'ai:reconcile-notice-save',
      resourceId: row.id,
      beforeSnapshot: { operationId, status: 'unknown' },
      afterSnapshot: { operationId, status: 'closed' },
    })
    result = 'closed'
  }
  const keepReceipt = receipt.type === 'resume' && state.result === result && row.lastReceiptHash
  yield* advanceRunRepo(
    row,
    { ...state, fields: {}, result, receiptWindow },
    randomUUID(),
    keepReceipt || hash,
    'settle',
  )
  return { result }
})

export const finishFormRun = Effect.fn('ai.finishFormRun')(function* (
  input: z.infer<typeof FinishFormRunInputSchema>,
) {
  const db = yield* DbService
  const finish = Effect.gen(function* () {
    const { actor, session, form } = yield* formContext(input.pathname)
    const row = yield* lockRunRepo(input, actor.id, actor.departmentId)
    const state = formStateSchema.safeParse(row.state).data
    if (
      !state ||
      state.session !== session ||
      state.pathname !== input.pathname ||
      state.draftRevision !== input.draftRevision ||
      (input.operationId && input.operationId !== state.operationId)
    ) {
      return yield* conflict()
    }
    const { receipt } = input
    const hash = digestAiModelProjection(receipt)
    if (state.result === 'blocked' && row.lastReceiptHash === hash) {
      return { result: state.result }
    }
    if (
      state.pathname === '/system/notices' &&
      (state.submitted ||
        state.result === 'closed' ||
        state.result === 'unverified' ||
        state.result === 'notSubmitted' ||
        (state.result === 'waiting' &&
          (receipt.type === 'saved' || receipt.type === 'submitting' || receipt.type === 'resume')))
    ) {
      return yield* checkNoticeSave(row, state, receipt, hash)
    }
    if (
      receipt.type === 'submitting' ||
      receipt.type === 'closeUnverified' ||
      Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0
    ) {
      return yield* conflict()
    }
    if (receipt.type === 'resume') {
      return { result: state.result }
    }
    if (state.result !== 'waiting') {
      if (row.lastReceiptHash !== hash) {
        return yield* conflict()
      }
      return { result: state.result }
    }
    const result =
      receipt.type === 'saved'
        ? (yield* form.verify({
            ...receipt,
            fields: state.fields,
            startedAt: row.createdAt.toString(),
          }))
          ? 'verified'
          : 'unverified'
        : receipt.type
    yield* advanceRunRepo(row, { ...state, fields: {}, result }, randomUUID(), hash)
    return { result } as const
  })
  if (input.pathname !== '/system/notices') {
    return yield* withCurrentAiAuthority(db.withTransaction(finish))
  }
  const review =
    input.receipt.type === 'submitting' && input.receipt.confirmedReference
      ? yield* CreationReview
      : undefined
  const transaction = review?.withTransaction ?? db.withTransaction
  return yield* transaction(withCurrentAiAuthority(finish, 'approval'))
})
