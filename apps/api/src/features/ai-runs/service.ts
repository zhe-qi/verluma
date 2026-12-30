import { randomUUID } from 'node:crypto'

import { tool } from 'ai'
import { Clock, Effect, Exit } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { estimateAiTokens, measuredAiTokens } from '#features/ai/logic'
import {
  allowedActions,
  digestAiModelProjection,
  withCurrentAiAuthority,
  type AiChatTurn,
} from '#features/ai/service'
import { newProposalsEnabled } from '#features/proposals/ports'
import { reviewProposal } from '#features/proposals/service'
import { AiService } from '#infra/ai/ai.layer'
import { AiEnvService } from '#infra/ai/env'
import { acquireAiStream } from '#infra/ai/quota'
import { DbService } from '#infra/db.layer'
import { RedisService } from '#infra/redis.layer'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { authorityDigest } from '#shared/proposal-digest'
import { CurrentRequestContext } from '#shared/request-context'
import {
  AiFormFieldsSchema,
  type FinishFormRunInputSchema,
  type AiFormViewSchema,
  DictTypeSchema,
  type AiRun,
  type ContinueAiRunInput,
  type StartAiRunInput,
} from '@verluma/contract'

import {
  formStateSchema,
  acceptReceipt,
  afterLookup,
  DICT_PAGE_TOOL,
  dictPageDescription,
  goalSchema,
  resolveGoal,
  runStateSchema,
  type RunRead,
  type RunState,
} from './logic.ts'
import { advanceRunRepo, insertRunRepo, lockRunRepo, type RunRow } from './repo.ts'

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
  if (!request) {
    return yield* appError('UNAUTHORIZED')
  }
  const registry = yield* AiCapabilityRegistry
  const lookup = registry.getReadTool(capability)
  const allowed = yield* allowedActions(actor, ['dict:read', 'dict:write'])
  if (!lookup?.inputSchema(allowed)) {
    return yield* unavailable()
  }
  return { actor, traceId: request.traceId, lookup, canDraft: allowed.has('dict:write') }
})

type RunContext = Effect.Success<ReturnType<typeof runContext>>

const readCode = Effect.fn('ai.readDictCode')(function* (
  context: RunContext,
  state: RunState,
  code: string,
) {
  const env = yield* AiEnvService
  const remaining =
    Math.min(state.activeLimitMs ?? 60_000, env.AI_STREAM_TIMEOUT_MS) - state.usage.activeMs
  if (state.reads.length >= 2 || remaining <= 0) {
    return yield* exhausted()
  }
  const plan = yield* Effect.try({
    try: () => context.lookup.parse({ code }),
    catch: () => unavailable(),
  })
  for (const action of new Set([plan.permission, ...plan.requiredReadPermissions])) {
    yield* authorizeAction(action)
  }
  const start = yield* Clock.currentTimeMillis
  // 已在持锁事务中，不能用会派生 Fiber 的 timeout 组合子包裹查询。
  const result = resultSchema.safeParse(yield* plan.execute())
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
    durationMs,
  }
  const advanced: RunState = {
    ...state,
    reads: [...state.reads, read],
    usage: { ...state.usage, activeMs: state.usage.activeMs + durationMs },
  }
  return { read, advanced, exceeded: durationMs > remaining }
})

function response(row: RunRow, state: RunState): AiRun {
  return {
    runId: row.id,
    version: row.version,
    callId: row.callId,
    tabId: row.tabId,
    viewVersion: row.viewVersion,
    expiresAt: row.expiresAt.toString(),
    action: state.action,
  }
}

const lookupGoal = Effect.fnUntraced(function* (
  context: RunContext,
  state: RunState,
  code: string,
  name: string | null,
) {
  const { read, advanced, exceeded } = yield* readCode(context, state, code)
  return {
    ...advanced,
    action: exceeded
      ? { type: 'done' as const, result: 'exhausted' as const }
      : afterLookup(read, state.prefill && context.canDraft ? name : null),
  }
})

export const startRun = Effect.fn('ai.startRun')(function* (input: StartAiRunInput) {
  const initial = yield* withCurrentAiAuthority(runContext())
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
  const goal = resolveGoal(input.intent, proposal)
  if (!goal) {
    return yield* unavailable()
  }
  return yield* createPageRun(input, goal, {
    conversationId: turn.conversation.id,
    modelId: turn.model.id,
    egressPolicyId: turn.model.egressPolicyId,
    usage: { ...usage, activeMs: Math.max(0, (yield* Clock.currentTimeMillis) - turn.started) },
  })
})

const createPageRun = Effect.fnUntraced(function* (
  input: StartAiRunInput,
  goal: NonNullable<ReturnType<typeof resolveGoal>>,
  metadata: Pick<RunState, 'modelId' | 'egressPolicyId' | 'conversationId' | 'usage'>,
) {
  // 推理期间可能已经退出登录、变更角色或切换部门，实际读取前重新核对。
  const context = yield* withCurrentAiAuthority(runContext())
  const env = yield* AiEnvService
  const activeLimitMs = metadata.conversationId
    ? env.AI_STREAM_TIMEOUT_MS
    : Math.min(60_000, env.AI_STREAM_TIMEOUT_MS)
  if (metadata.usage.activeMs >= activeLimitMs) {
    return yield* exhausted()
  }
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const prefill = goal.prefill && context.canDraft
      let state: RunState = {
        authorityHash: authorityDigest(context.actor),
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
        state = yield* lookupGoal(context, state, goal.code, goal.name)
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
      return response(row, state)
    }),
  )
})

export const continueRun = Effect.fn('ai.continueRun')(function* (input: ContinueAiRunInput) {
  const context = yield* withCurrentAiAuthority(runContext())
  const db = yield* DbService
  const hash = digestAiModelProjection(input)
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const row = yield* lockRunRepo(input, context.actor.id, context.actor.departmentId)
      const parsed = runStateSchema.safeParse(row.state)
      if (!parsed.success || Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0) {
        return yield* conflict()
      }
      const state = parsed.data
      if (state.action.type === 'draft' || state.action.type === 'awaitSave') {
        yield* authorizeAction('dict:write')
      }
      // 先按动作复验，缺权仍返回 403。身份发生变化时连幂等回执也不可回放。
      if (state.authorityHash !== authorityDigest(context.actor)) {
        return yield* conflict()
      }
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
      if (lostResponse && state.action.type === 'done') {
        return response(row, state)
      }
      if (
        input.receipt.type === 'resume' &&
        state.action.type === 'clarify' &&
        state.usage.activeMs >=
          Math.min(state.activeLimitMs ?? 60_000, (yield* AiEnvService).AI_STREAM_TIMEOUT_MS)
      ) {
        return yield* exhausted()
      }
      const event = acceptReceipt(state.action, input.receipt)
      const next = yield* match(event)
        .with({ kind: 'reject' }, () => Effect.fail(conflict()))
        .with({ kind: 'advance' }, ({ action }) => Effect.succeed({ ...state, action }))
        .with({ kind: 'lookup' }, ({ code, name }) => lookupGoal(context, state, code, name))
        .with({ kind: 'recheck' }, ({ code }) =>
          readCode(context, state, code).pipe(
            Effect.map(({ read, advanced, exceeded }): RunState => ({
              ...advanced,
              action: {
                type: 'done',
                code,
                result: exceeded ? 'exhausted' : read.recordId ? 'found' : 'notFound',
              },
            })),
          ),
        )
        .with({ kind: 'verify' }, ({ code, id }) =>
          readCode(context, state, code).pipe(
            Effect.map(({ read, advanced, exceeded }): RunState => ({
              ...advanced,
              action: {
                type: 'done',
                code,
                result: exceeded ? 'exhausted' : read.recordId === id ? 'verified' : 'unverified',
              },
            })),
          ),
        )
        .exhaustive()
      const updated = yield* advanceRunRepo(
        row,
        { ...next, previousCallId: row.callId },
        randomUUID(),
        hash,
      )
      return response(updated, next)
    }),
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
export const startFormRun = Effect.fn('ai.startFormRun')(
  function* (view: z.infer<typeof AiFormViewSchema> & { pathname: string }, raw: unknown) {
    const { actor, session, traceId, form } = yield* formContext(view.pathname)
    const parsed = form.schema.safeParse(raw)
    if (!parsed.success) {
      return yield* appError('VALIDATION_ERROR')
    }
    const fields = AiFormFieldsSchema.safeParse(yield* form.prepare(parsed.data)).data
    if (!fields) {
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
        session,
        pathname: view.pathname,
        draftRevision: view.draftRevision,
        fields,
        result: 'waiting',
      },
    })
    return { ...view, runId: row.id, expiresAt: row.expiresAt.toString(), fields }
  },
  (program) => withCurrentAiAuthority(program),
)

export const finishFormRun = Effect.fn('ai.finishFormRun')(
  function* (input: z.infer<typeof FinishFormRunInputSchema>) {
    const db = yield* DbService
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const { actor, session, form } = yield* formContext(input.pathname)
        const row = yield* lockRunRepo(input, actor.id, actor.departmentId)
        const state = formStateSchema.safeParse(row.state).data
        if (
          !state ||
          state.session !== session ||
          state.pathname !== input.pathname ||
          state.draftRevision !== input.draftRevision ||
          Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0
        ) {
          return yield* conflict()
        }
        const { receipt } = input
        if (receipt.type === 'resume') {
          return { result: state.result }
        }
        const hash = digestAiModelProjection(receipt)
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
      }),
    )
  },
  (program) => withCurrentAiAuthority(program),
)
