import { randomUUID } from 'node:crypto'

import { trace } from '@opentelemetry/api'
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type FinishReason,
  type LanguageModelUsage,
  type ModelMessage,
  type UIMessage,
  type UIMessageStreamWriter,
} from 'ai'
import { Cause, Context, Effect, Exit, Option } from 'effect'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { startDisableSelection } from '#features/ai-disable/service'
import { startUserSelection } from '#features/ai-runs/ai.service'
import { FORM_TOOL, USER_SELECTION_TOOL, DICT_PAGE_TOOL } from '#features/ai-runs/logic'
import {
  takeClarification,
  saveClarification,
  type ClarificationGoal,
} from '#features/ai-runs/queries'
import { startFormRun, startChatRun } from '#features/ai-runs/service'
import {
  editLayout,
  readLayout,
  listComponents,
  chooseLayout,
  layoutClarification,
  matchesLayoutRequest,
  resumeLayout,
  stageLayout,
  describeLayout,
  matchesProposalTarget,
  accessRequestInput,
  menuRequestInput,
  statusRequestInput,
  type WorkbenchDraft,
} from '#features/ai/ai.logic'
import {
  AI_SNAPSHOT_PROJECTION_VERSION,
  classifyAiBoundaryError,
  type AiStepSummary,
  buildModelContextWindow,
  redactAiFieldsWithStats,
  type AiAssistantContent,
  type AiContextGroup,
  type AiJson,
  type AiToolResult,
} from '#features/ai/logic'
import {
  aiDecisionReceipt,
  allowedActions,
  readAiWorkbench,
  commitAiWorkbench,
  checkTaskDocuments,
  assertCurrentAiTurn,
  decideAiTool,
  executeAiReadTool,
  finishAiChat,
  prepareAiChat,
  prepareAiContinuation,
  previewAiWriteTool,
  proposeAiWriteTool,
  proposeCurrentChange,
  recordAiFailedToolExecution,
  recordAiPageReadCredential,
  verifyAiSessionActive,
  withCurrentAiAuthority,
  type AiDecision,
  type AiChatTurn,
} from '#features/ai/service'
import { workbenchReceipt } from '#features/dashboard/service'
import { AiService, aiCacheReadUsage, type AiServiceShape } from '#infra/ai/ai.layer'
import { AiEnvService, type AiEnv } from '#infra/ai/env'
import type { AuthServiceShape } from '#infra/auth.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import type { AppEnv } from '#infra/env'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { exportAdvice } from '#shared/ai/dialogue'
import { applicationDraft, requestsApplicationDraft } from '#shared/ai/document-goal'
import { PersonalMemory } from '#shared/ai/memory'
import {
  matchesDisableSelection,
  matchesPageForm,
  matchesWriteTarget,
  proposalScope,
  requestedPageAction,
} from '#shared/ai/task-target'
import { AiTurnBudget, createTurnBudget, withStepBudget } from '#shared/ai/turn-budget'
import { authorizeAction } from '#shared/data-scope/access'
import { AppError, appError, type CapacityUnavailable } from '#shared/errors'
import type { AppRouterServices } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext, type RequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import {
  ProposedChangeSchema,
  ALL_PERMISSIONS,
  AI_PAGE_READ_TOOL,
  AiChatRequestSchema,
  AiPageReadResponseSchema,
  AiPageReadTargetSchema,
  type AiToolExecutionOutput,
  type AiActionableToolError,
  type Permission,
} from '@verluma/contract'
import { wideEventContext, type WideEventCollector } from '@verluma/runtime'

import { OPEN_PAGE, APPLY_FILTERS, planPageNavigation } from '../ai-page-action.ts'
import { provideAiBrowserPage, readAiBrowserPage } from '../ai-page-read.ts'
import { confirmPageNavigation } from '../ai-page-receipt.ts'
import { checkedProse, createTurnOutput } from '../ai-stream-output.ts'
import {
  DISABLE_SELECTION_TOOL,
  aiActionDisabled,
  disableSelectionGoal,
  buildAiTools,
  classifyAiToolError,
  failedToolPermission,
  isAiWriteTool,
} from '../ai-tools.ts'
import { toWebHeaders } from '../context.ts'
import { getReplyTraceId, normalizeOrigin, sendHttpError } from '../utils.ts'
import { deferWideEventOnDisconnect, emitWideEventOnce } from '../wide-event.ts'
import { isCookieCsrfAllowed } from './rpc.plugin.ts'

interface AiPluginOptions {
  readonly env: AppEnv
  readonly auth: AuthServiceShape
  readonly baseContext: Context.Context<never>
  readonly shutdownSignal?: AbortSignal
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
}

type StreamContext = AppRouterServices | CurrentActor
const providerErrorMessage = 'AI 生成失败，请稍后重试'
const chatRequestSchema = z.union([AiChatRequestSchema, AiPageReadResponseSchema])

function storedFinishReason(reason: FinishReason) {
  switch (reason) {
    case 'stop':
    case 'length':
    case 'error':
      return reason
    case 'tool-calls':
      return 'tool_calls'
    case 'content-filter':
      return 'content_filter'
    case 'interrupted':
    case 'other':
      return 'error'
  }
}

type ExecutedRead = Effect.Success<ReturnType<typeof executeAiReadTool>>
const json = z.json()

/** 供应商用量与估算值统一收敛为有限非负整数，避免 NaN/小数污染日额度计数。 */
function tokenCount(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

// 保留两侧的实测标记，业务结算可以补估，审计摘要仍要区分缺失与零用量。
function resolveStepUsage(
  usage: LanguageModelUsage,
  reserved: number | undefined,
  estimatedInput: number,
  maxOutput: number,
) {
  const measured = (value: number | undefined) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
  const hasInput = measured(usage.inputTokens)
  const hasOutput = measured(usage.outputTokens)
  // 未启用日额度时预留量为零，仍需在账本保守计量缺失部分。
  const budget = reserved || tokenCount(estimatedInput) + tokenCount(maxOutput)
  const stepInput = tokenCount(hasInput ? usage.inputTokens : estimatedInput)
  const stepOutput = hasOutput
    ? tokenCount(usage.outputTokens)
    : Math.max(tokenCount(maxOutput), budget - stepInput)
  return { hasInput, hasOutput, stepInput, stepOutput, stepEstimated: !hasInput || !hasOutput }
}

const pageRunTools = new Set<string>([
  FORM_TOOL,
  DISABLE_SELECTION_TOOL,
  USER_SELECTION_TOOL,
  DICT_PAGE_TOOL,
])

function toolRounds(
  messages: readonly ModelMessage[],
  calls: ReadonlyMap<string, ExecutedRead>,
  recoverableErrors: ReadonlyMap<string, AiActionableToolError>,
  pageSources: ReadonlyMap<string, string>,
  requireEvidence: boolean,
) {
  const groups: AiContextGroup[] = []
  for (const [index, message] of messages.entries()) {
    const results = messages[index + 1]
    if (
      message.role !== 'assistant' ||
      typeof message.content === 'string' ||
      results?.role !== 'tool'
    ) {
      continue
    }
    const assistant: AiAssistantContent[] = []
    const outputs: AiToolResult[] = []
    const sourceIds: string[] = []
    const text = message.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('')
    const safe = !requireEvidence && checkedProse(text) === text
    for (const part of message.content) {
      // 后续步骤只接收已执行的工具、受控参数和实际投影，不能拿模型先前的猜测当证据。
      if (safe && (part.type === 'text' || part.type === 'reasoning')) {
        assistant.push({ type: part.type, text: part.text })
      }
      if (part.type !== 'tool-call') {
        continue
      }
      const { toolCallId, toolName } = part
      const execution = calls.get(toolCallId)
      const result = results.content.find(
        (entry) => entry.type === 'tool-result' && entry.toolCallId === toolCallId,
      )
      const failure = recoverableErrors.get(toolCallId)
      if (
        (!execution &&
          !failure &&
          toolName !== AI_PAGE_READ_TOOL &&
          !pageSources.has(toolCallId)) ||
        result?.type !== 'tool-result'
      ) {
        continue
      }
      const output = failure
        ? { ok: false, ...failure }
        : result.output.type === 'json'
          ? json.parse(result.output.value)
          : undefined
      if (output === undefined) {
        continue
      }
      assistant.push({
        type: 'tool-call',
        toolCallId,
        toolName,
        input: failure ? {} : (execution?.modelArgs ?? json.parse(part.input)),
      })
      outputs.push({
        type: 'tool-result',
        toolCallId,
        toolName,
        output: { type: 'json', value: output },
      })
      const source = execution?.part.executionId ?? pageSources.get(toolCallId)
      if (source) {
        sourceIds.push(source)
      }
    }
    if (outputs.length) {
      groups.push({
        messages: [
          { role: 'assistant', content: assistant },
          { role: 'tool', content: outputs },
        ],
        sourceIds,
      })
    }
  }
  return groups
}

type BoundaryStage = Parameters<typeof classifyAiBoundaryError>[1]

function recordBoundary(
  wide: WideEventCollector | undefined,
  error: unknown,
  stage: BoundaryStage,
  shutdownSignal?: AbortSignal,
) {
  const diagnostic =
    shutdownSignal?.aborted && error === shutdownSignal.reason
      ? { errorTag: 'AbortError', errorCode: 'AI_SHUTDOWN', safeWhy: '服务停机，已中断生成' }
      : classifyAiBoundaryError(error, stage)
  wide?.recordError({
    errorTag: diagnostic.errorTag,
    errorCode: diagnostic.errorCode,
    why: diagnostic.safeWhy,
  })
  return diagnostic
}

interface StreamLifecycle {
  env: AiEnv
  wide: WideEventCollector | undefined
  disconnected: AbortSignal
  shutdownSignal?: AbortSignal
  deferDisconnectEvent: () => void
  emitDisconnected: () => Promise<void> | undefined
  onStreamDone?: () => void
}

// 停机只中断模型准备和生成，审批、回执、用量结算与终态回写保留各自的生命周期。
function generationSignal({ env, disconnected, shutdownSignal }: StreamLifecycle) {
  return AbortSignal.any([
    disconnected,
    ...(shutdownSignal ? [shutdownSignal] : []),
    AbortSignal.timeout(env.AI_STREAM_TIMEOUT_MS),
  ])
}

function streamTurn(
  turn: AiChatTurn,
  ai: AiServiceShape,
  signal: AbortSignal,
  context: Context.Context<StreamContext>,
  lifecycle: StreamLifecycle,
  continuation?: string,
) {
  const run = Effect.runPromiseWith(context)
  const registry = Context.get(context, AiCapabilityRegistry)
  const resultSources = new Set<string>()
  const calls = new Map<string, ExecutedRead>()
  const { wide, env } = lifecycle
  const budget = createTurnBudget(env.AI_STREAM_TIMEOUT_MS, env.AI_MAX_STEPS)
  const toolPromises = new Map<string, Promise<AiToolExecutionOutput | null>>()
  const staged = new Set<string>()
  const recoverableErrors = new Map<string, AiActionableToolError>()
  const pageSources = new Map<string, string>()
  const initial = buildModelContextWindow({ ...turn.limits, history: turn.history })
  async function executeTurn(writer: UIMessageStreamWriter<UIMessage>) {
    if (!continuation) {
      const { id, title, status } = turn.conversation
      const session = { conversationId: id, title, status }
      writer.write({ type: 'data-session', data: session, transient: true })
    }
    let cancelled = false
    async function consumePending() {
      if (cancelled) {
        return true
      }
      if (!turn.reply) {
        return true
      }
      const valid =
        turn.pageBinding &&
        turn.pointer &&
        (await run(
          withCurrentAiAuthority(takeClarification(turn.pageBinding, turn.pointer, true)),
          { signal },
        ))
      writer.write({ type: 'data-clarification-cleared', data: {}, transient: true })
      return Boolean(valid)
    }
    if (turn.reply?.type === 'expired') {
      writer.write({ type: 'data-clarification-cleared', data: {}, transient: true })
    }
    const span = trace.getActiveSpan()
    span?.setAttributes({
      'ai.page.protocol': turn.navigationTaskId ? 2 : 1,
      'ai.page.available': turn.definitions
        .filter((tool) => tool.riskTier === 'client')
        .map((tool) => tool.name),
      'ai.page.resume': turn.reply?.type ?? 'none',
    })
    const messages = initial?.messages ?? []
    const layout: {
      editing: boolean
      draft?: WorkbenchDraft
      question?: NonNullable<ReturnType<typeof layoutClarification>>
      proof?: string
      callId?: string
      failed: boolean
    } = {
      failed: false,
      editing: false,
    }
    const layoutCalls = new Set<string>()
    let layoutQueue = Promise.resolve()
    const canCommitLayout = () => guardStop && finishReason === 'tool_calls'
    const report = { failed: false }
    const reportGenerationFailure = () => {
      if (report.failed) {
        return
      }
      report.failed = true
      if (continuation) {
        writer.write({
          type: 'data-continuation',
          data: { message: '审批已提交，模型续写失败' },
          transient: true,
        })
      } else {
        writer.write({ type: 'error', errorText: providerErrorMessage })
      }
    }
    const handoffState = { requested: false, truncated: false, verifyAnswer: false }
    const verificationRequests = new Set<string>()
    let independentDraft = false
    let documentAttempts = 0
    let documentError: AiActionableToolError | undefined
    let pageReadCount = 0
    let redactHits = 0
    let guardStop = false
    let windowStats = turn.windowStats
    const steps: AiStepSummary[] = []
    let stepIndex = 0
    let stepStart = performance.now()
    // 已开始与已回调 onStepEnd 的步数：中断或供应商错误时差值为未结算步，收尾需按估算补记。
    const stepUsageCount = { started: 0, reported: 0 }
    const preferenceUsage = {
      candidates: 0,
      filteredSteps: 0,
      includedSteps: 0,
      estInput: 0,
    }
    const stepReserves = new Map<number, number>()
    let usageEstimated = false
    const elapsed = () => Math.max(0, Math.round(performance.now() - stepStart))
    function failStep(error: unknown, stage: BoundaryStage) {
      if (steps[stepIndex]?.outcome === 'failed') {
        return
      }
      const { errorCode } = recordBoundary(wide, error, stage)
      if (!steps[stepIndex] && stepIndex < env.AI_MAX_STEPS) {
        steps[stepIndex] = {
          i: stepIndex,
          outcome: 'failed',
          stage,
          code: errorCode,
          ms: elapsed(),
        }
      }
    }
    function providerFailureMessage(error: unknown) {
      if (!signal.aborted && steps[stepIndex]?.outcome !== 'failed') {
        recordBoundary(wide, error, 'provider')
      }
      return providerErrorMessage
    }
    function abortStep() {
      recordBoundary(wide, signal.reason, 'provider', lifecycle.shutdownSignal)
      if (!steps[stepIndex] && stepIndex < env.AI_MAX_STEPS) {
        steps[stepIndex] = { i: stepIndex, outcome: 'aborted', ms: elapsed() }
      }
    }
    async function recordToolFailure(
      name: string,
      callId: string,
      input: unknown,
      failure: unknown,
      combined: AbortSignal,
      requiredPermission: Permission = failedToolPermission(registry, name, input),
    ) {
      recordBoundary(wide, combined.aborted ? combined.reason : failure, 'tool')
      let error = classifyAiToolError(failure)
      if (!combined.aborted) {
        const hasCandidates =
          error.code === 'AMBIGUOUS_MATCH' && (error.candidates?.length ?? 0) > 0
        const optionalReadPermissions = hasCandidates
          ? [...(registry.getReadTool(name)?.failureReadPermissions?.(input) ?? [])]
          : []
        const saved = await Effect.runPromiseExitWith(context)(
          recordAiFailedToolExecution(turn, {
            toolName: name,
            callId,
            riskTier:
              name === editLayout ? 'preference' : isAiWriteTool(registry, name) ? 'write' : 'read',
            requiredPermission,
            errorCode: error.code,
            ...(hasCandidates ? { captureSource: true, optionalReadPermissions } : {}),
          }),
        )
        if (Exit.isFailure(saved)) {
          recordBoundary(wide, Cause.squash(saved.cause), 'tool')
          error = classifyAiToolError(undefined)
        } else if (hasCandidates && saved.value) {
          resultSources.add(saved.value)
        }
      }
      recoverableErrors.set(callId, error)
      return error
    }

    const verifiedTools = new Set(
      turn.definitions.flatMap(({ name }) =>
        registry.getReadTool(name)?.finalAnswer || name === 'getNoticeStatus' ? [name] : [],
      ),
    )
    const businessChecks = [
      ...(turn.checkMenu ? ['diagnoseMenuAccess'] : []),
      ...(turn.checkAccess ? ['diagnoseUserAccess'] : []),
      ...(turn.checkExport ? ['getExportStatus'] : []),
      ...(turn.checkNotice ? ['getNoticeStatus'] : []),
    ]
    const verifyBusiness = businessChecks.length > 0
    const output = createTurnOutput(
      writer,
      turn,
      verifyBusiness || turn.checkDocuments || !!continuation,
      turn.needsReceipt,
    )
    const { handoff, sendToolOutput } = output
    async function blockedAction() {
      const restriction = turn.restriction ?? '本轮仅回答，未发出操作指令。'
      if (!turn.checkDocuments || verificationRequests.has('queryDocuments')) {
        return restriction
      }
      const status = await run(
        withCurrentAiAuthority(
          checkTaskDocuments(turn, budget.remainingMs()).pipe(withStepBudget(budget)),
        ),
        { signal },
      )
      return status + restriction
    }
    async function clarify(goal: ClarificationGoal) {
      if (!turn.pageBinding || aiActionDisabled('clarification')) {
        return false
      }
      const pointer = await run(withCurrentAiAuthority(saveClarification(turn.pageBinding, goal)), {
        signal,
      })
      span?.setAttribute('ai.page.clarification', goal.type)
      writer.write({ type: 'data-clarification', data: pointer, transient: true })
      return true
    }

    async function applyPage(name: string, input: unknown, callId: string) {
      const requested = requestedPageAction(
        turn.intent,
        name,
        input,
        turn.sourcePathname,
        (path) => registry.getPage(path)?.title,
      )
      const plan = planPageNavigation(
        name,
        requested,
        {
          ...turn,
          messages:
            initial?.windowStats.dropped ||
            initial?.windowStats.hiddenSources ||
            !turn.definitions.some(({ name }) => name === 'queryUsers')
              ? []
              : messages,
          pending: turn.reply,
        },
        callId,
      )
      if (
        !plan ||
        aiActionDisabled(name) ||
        !turn.definitions.some((def) => def.name === name) ||
        pageSources.has(callId) ||
        toolPromises.has(callId)
      ) {
        handoff('未能应用页面操作。请核对目标页面、筛选条件和范围。')
        return
      }
      if (!(await consumePending())) {
        handoff('待答任务已过期，请重新说明目标。')
        return
      }

      handoff(
        await confirmPageNavigation(plan, {
          turn,
          name,
          callId,
          writer,
          context,
          signal,
          span,
          clarify,
          resultSources,
        }),
      )
    }
    let finishReason: ReturnType<typeof storedFinishReason> | 'aborted' = 'error'
    // 与 SDK 工具走同一授权、审计和投影链。补齐明确目标的只读核验，无需再次请求模型。
    async function readTool(name: string, input: unknown, callId: string, combined: AbortSignal) {
      const execution = await run(
        withCurrentAiAuthority(
          Effect.andThen(assertCurrentAiTurn(turn), executeAiReadTool(turn, name, input, callId)),
        ).pipe(Effect.provideService(AiTurnBudget, { intent: turn.intent, budget })),
        { signal: combined },
      )
      if (registry.getReadTool(name)?.currentTurnOnly || verifiedTools.has(name)) {
        await run(withCurrentAiAuthority(assertCurrentAiTurn(turn)), { signal: combined })
      }
      combined.throwIfAborted()
      calls.set(callId, execution)
      redactHits += execution.redactHits
      return { kind: 'card' as const, card: execution.card }
    }
    async function answerLocally() {
      await run(withCurrentAiAuthority(assertCurrentAiTurn(turn)), { signal })
      writer.write({ type: 'start', messageId: turn.assistantId })
      if (turn.local === 'memory') {
        const port = Context.get(context, PersonalMemory)
        const answer = port
          ? await run(
              withCurrentAiAuthority(port.command(turn.intent)).pipe(
                Effect.catch(() =>
                  Effect.succeed('无法确认个人偏好操作结果，请到个人长期偏好中核对。'),
                ),
              ),
              { signal },
            )
          : '当前未启用个人记忆服务。'
        output.sendText('personal-preference', answer)
        return
      }
      if (turn.localReply) {
        output.sendText('directory', turn.localReply)
        return
      }
      const catalog = turn.local === 'catalog'
      const name = catalog ? 'browseDocuments' : 'getExportStatus'
      if (!catalog && !turn.exportTarget) {
        const reason = turn.definitions.length
          ? '你指的是哪次导出？可以从导出任务列表复制任务编号。'
          : '本轮无法读取导出任务。请在导出任务中查看状态。'
        output.sendText(
          'clarify-export',
          [turn.restriction, /失败|报错|原因/.test(turn.intent) && exportAdvice, reason]
            .filter(Boolean)
            .join('\n\n'),
        )
        return
      }
      if (!budget.takeTool()) {
        handoff('本轮查询时间已用完，请稍后再试。')
        return
      }
      const input = catalog ? {} : { id: turn.exportTarget }
      const callId = randomUUID()
      try {
        const result = await readTool(name, input, callId, signal)
        sendToolOutput(name, callId, result)
        const empty = z.object({ empty: z.literal(true) }).safeParse(result.card.result).success
        const answer = catalog
          ? empty
            ? '当前没有可阅读的已发布资料。'
            : '先列出以下几份资料。点击标题可以查看原文。'
          : (calls.get(callId)?.finalAnswer ?? '暂时无法核实这次导出的状态。')
        output.sendText('local-result', answer)
      } catch (error) {
        signal.throwIfAborted()
        const failure = await recordToolFailure(name, callId, input, error, signal)
        handoff(
          catalog
            ? failure.code === 'PERMISSION_DENIED'
              ? '当前账号无法读取知识库目录。'
              : '知识库目录暂时无法读取，请稍后再试。'
            : '暂时无法核实这次导出的状态，请在导出任务中查看。',
        )
      }
    }

    async function completeChecks() {
      const actorId = Context.get(context, CurrentActor).id
      const required = [...businessChecks]
      if (turn.checkDocuments) {
        required.unshift('queryDocuments')
      }
      for (const name of required) {
        if (
          verificationRequests.has(name) ||
          !verifiedTools.has(name) ||
          (name === 'queryDocuments' && documentAttempts > 0)
        ) {
          continue
        }
        const args =
          name === 'queryDocuments'
            ? { query: turn.intent }
            : name === 'diagnoseMenuAccess'
              ? menuRequestInput(turn.intent, actorId)
              : name === 'diagnoseUserAccess'
                ? accessRequestInput(turn.intent, actorId)
                : statusRequestInput(turn.intent, name)
        if (!args || !budget.takeTool()) {
          continue
        }
        const callId = randomUUID()
        verificationRequests.add(name)
        try {
          // oxlint-disable-next-line no-await-in-loop -- 前一项核验与后续查询共享截止时间。
          sendToolOutput(name, callId, await readTool(name, args, callId, signal))
        } catch (error) {
          signal.throwIfAborted()
          // oxlint-disable-next-line no-await-in-loop -- 失败只记一次，不能重试同一工具。
          const failure = await recordToolFailure(name, callId, args, error, signal)
          sendToolOutput(name, callId, { kind: 'recoverable_error', error: failure })
        }
      }
    }
    let inputTokens = 0
    let outputTokens = 0
    let contextUsedTokens: number | undefined
    let cacheReadTokens: number | undefined
    async function generateResponse(firstWindow: NonNullable<typeof initial>) {
      let documentsStarted = false
      const tools = buildAiTools(
        registry,
        turn.definitions,
        turn.redactions,
        (name, input, callId, toolSignal) => {
          const existing = toolPromises.get(callId)
          if (existing) {
            return existing
          }
          // 只有参数校验失败且尚未发起检索时，才允许在下一步纠正一次。
          if (name === 'queryDocuments' && documentsStarted) {
            return Promise.resolve(null)
          }
          if (name === 'queryDocuments') {
            documentsStarted = true
            documentAttempts++
          }
          if (!budget.takeTool()) {
            guardStop = true
            return Promise.resolve(null)
          }
          const combined = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal
          const task = async (): Promise<AiToolExecutionOutput | null> => {
            try {
              // 校验失败仍可由 SDK 在下一步纠正，成功仅暂存调用标识，未写入待审批单。
              if (isAiWriteTool(registry, name)) {
                await run(withCurrentAiAuthority(previewAiWriteTool(turn, name, input)), {
                  signal: combined,
                })
                staged.add(callId)
                return null
              }
              return await readTool(name, input, callId, combined)
            } catch (failure) {
              return {
                kind: 'recoverable_error',
                error: await recordToolFailure(name, callId, input, failure, combined),
              }
            }
          }
          const pending = task()
          toolPromises.set(callId, pending)
          return pending
        },
        async (input, callId, toolSignal, name) => {
          const target = AiPageReadTargetSchema.safeParse(input)
          const options = {
            signal: toolSignal ? AbortSignal.any([signal, toolSignal]) : signal,
          }
          const pathname = target.data?.pathname ?? turn.sourcePathname
          const failedPageRead = async (failure: unknown) => {
            const error = await recordToolFailure(
              name,
              callId,
              input,
              failure,
              options.signal,
              (pathname ? registry.getPage(pathname)?.permission : undefined) ?? 'ai:use',
            )
            sendToolOutput(name, callId, { kind: 'recoverable_error', error })
            return { ok: false, ...error }
          }
          if (!target.success) {
            return failedPageRead(target.error)
          }
          if (pageReadCount >= 4 || !budget.takeTool()) {
            return { status: 'unavailable' }
          }
          pageReadCount++
          try {
            const read = readAiBrowserPage(
              target.data,
              turn.sourcePathname,
              (requestId, pathname) => {
                writer.write({
                  type: 'data-page-read',
                  data: {
                    requestId,
                    field: target.data.field,
                    pathname,
                  },
                  transient: true,
                })
              },
              undefined,
            )
            const result = await run(
              withCurrentAiAuthority(Effect.andThen(assertCurrentAiTurn(turn), read)),
              options,
            )
            if (result.status === 'available') {
              const id = await run(
                withCurrentAiAuthority(
                  Effect.andThen(
                    assertCurrentAiTurn(turn),
                    recordAiPageReadCredential(
                      turn,
                      { pathname: result.pathname, field: target.data.field },
                      callId,
                    ),
                  ),
                ),
                options,
              )
              pageSources.set(callId, id)
              resultSources.add(id)
            }
            if ('truncated' in result && result.truncated) {
              handoffState.truncated = true
            }
            const redacted = redactAiFieldsWithStats(json.parse(result), turn.redactions)
            redactHits += redacted.hits
            return redacted.value
          } catch (error) {
            return failedPageRead(error)
          }
        },
        (callId) => calls.get(callId)?.modelOutput,
        (name, input, callId, toolSignal) => {
          const combined = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal
          const result = layoutQueue.then(async (): Promise<AiJson> => {
            try {
              combined.throwIfAborted()
              if (!budget.takeTool() || layoutCalls.has(callId)) {
                throw appError('VALIDATION_ERROR')
              }
              layoutCalls.add(callId)
              if (name === readLayout || name === listComponents) {
                const read = await run(
                  withCurrentAiAuthority(readAiWorkbench(turn, callId, name, layout.draft)),
                  { signal: combined },
                )
                layout.draft = read.draft
                layout.proof = read.id
                resultSources.add(read.id)
                pageSources.set(callId, read.id)
                return redactAiFieldsWithStats(
                  json.parse({ ...describeLayout(read.draft, input), ...read.catalog }),
                  turn.redactions,
                ).value
              }
              layout.editing = true
              if (
                !layout.draft ||
                !layout.proof ||
                layout.question ||
                !matchesLayoutRequest(
                  turn.intent,
                  input,
                  layout.draft.definition,
                  turn.reply?.type === 'layout',
                )
              ) {
                throw appError('VALIDATION_ERROR')
              }
              const caps: ReadonlySet<string> = await run(
                withCurrentAiAuthority(
                  allowedActions(Context.get(context, CurrentActor), ALL_PERMISSIONS),
                ),
                { signal: combined },
              )
              const permissions = { audit: caps.has('audit:read'), ops: caps.has('ops:read') }
              const question = layoutClarification(input, layout.draft.definition)
              if (question && !layout.draft.edits.length) {
                layout.question = question
                return { clarify: true }
              }
              const choice = chooseLayout.safeParse(input).data
              if (turn.reply?.type === 'layout' && !choice) {
                throw appError('VALIDATION_ERROR')
              }
              const draft =
                choice && turn.reply?.type === 'layout'
                  ? resumeLayout(turn.reply, choice.ordinal, layout.draft, permissions)
                  : stageLayout(layout.draft, input, permissions)
              layout.draft = draft
              layout.callId = callId
              pageSources.set(callId, layout.proof)
              return { preview: true, changes: draft.edits.length }
            } catch (failure) {
              layout.failed = true
              const error = await recordToolFailure(name, callId, input, failure, combined)
              return { ok: false, ...error }
            }
          })
          layoutQueue = result.then(
            () => undefined,
            () => undefined,
          )
          return result
        },
      )
      const memory =
        !continuation && turn.memoryTopics?.length
          ? Context.get(context, PersonalMemory)
          : undefined
      const candidate =
        memory && turn.memoryTopics
          ? await run(memory.recall(turn.model.egressPolicyId, turn.memoryTopics), { signal })
          : undefined
      if (candidate) {
        preferenceUsage.candidates++
      }
      const generation = ai.generate({
        model: turn.model,
        reasoningEffort: turn.reasoningEffort,
        instructions: turn.limits.instructions,
        tools,
        messages: firstWindow.messages,
        signal,
        stopWhen: () => guardStop,
        prepareStep: async ({ stepNumber, responseMessages }) => {
          stepIndex = stepNumber
          stepStart = performance.now()
          try {
            await run(
              withCurrentAiAuthority(continuation ? Effect.void : assertCurrentAiTurn(turn)),
              {
                signal,
              },
            )
            const followups = toolRounds(
              responseMessages,
              calls,
              recoverableErrors,
              pageSources,
              turn.needsReceipt || verifyBusiness || turn.checkDocuments || !!turn.navigationTaskId,
            )
            const window =
              stepNumber === 0
                ? firstWindow
                : buildModelContextWindow({
                    ...turn.limits,
                    history: turn.history,
                    followups,
                  })
            if (
              !window ||
              (stepNumber > 0 && (followups.length === 0 || !window.latestFollowupIncluded))
            ) {
              throw appError('VALIDATION_ERROR')
            }
            const label =
              candidate && memory
                ? await run(memory.validate(candidate, turn.model.egressPolicyId), { signal })
                : undefined
            const enriched = label
              ? buildModelContextWindow({
                  ...turn.limits,
                  history: turn.history,
                  followups: stepNumber === 0 ? undefined : followups,
                  memory: label,
                })
              : undefined
            const reserve = (selected: typeof firstWindow) =>
              turn.quota
                .reserveStep(stepNumber, selected.windowStats.estInput, turn.model.maxOutputTokens)
                .pipe(Effect.map((reserved) => ({ reserved, selected })))
            const { reserved, selected } = await run(
              enriched && enriched.tokens > window.tokens
                ? reserve(enriched).pipe(
                    Effect.catch((error) =>
                      error.code === 'RATE_LIMITED' ? reserve(window) : Effect.fail(error),
                    ),
                  )
                : reserve(window),
              { signal },
            )
            if (candidate) {
              if (selected === enriched) {
                preferenceUsage.includedSteps++
                preferenceUsage.estInput += selected.tokens - window.tokens
              } else {
                preferenceUsage.filteredSteps++
              }
            }
            stepReserves.set(stepNumber, reserved)
            stepUsageCount.started += 1
            windowStats = selected.windowStats
            for (const id of selected.sourceIds) {
              resultSources.add(id)
            }
            return { messages: selected.messages }
          } catch (error) {
            failStep(error, 'prepare')
            throw new Error('无法准备模型上下文')
          }
        },
        onStepError: ({ error }) => failStep(error, 'provider'),
        onAbort: abortStep,
        onError: ({ error }) => {
          providerFailureMessage(error)
        },
        onStepEnd: async ({ stepNumber, usage, finishReason: reason, toolCalls, content }) => {
          for (const call of toolCalls) {
            if (
              call.invalid &&
              !call.providerExecuted &&
              turn.definitions.some((def) => def.name === call.toolName)
            ) {
              if (layout.editing) {
                layout.failed = true
              }
              // SDK 对非法 JSON 跳过 execute；在下一次 prepareStep 前补记失败流水并替换原始错误。
              // oxlint-disable-next-line no-await-in-loop -- 同一步中的无效参数按顺序补记，限制数据库并发。
              const error = await recordToolFailure(
                call.toolName,
                call.toolCallId,
                {},
                appError('VALIDATION_ERROR'),
                signal,
              )
              sendToolOutput(call.toolName, call.toolCallId, { kind: 'recoverable_error', error })
            }
          }
          const toolNames = toolCalls.map(({ toolName }) =>
            turn.definitions.some(({ name }) => name === toolName) ? toolName : 'unknown',
          )
          // 客户端工具或成功提案可能直接结束；SDK 的步数上限也可能同时命中。
          if (
            layout.editing &&
            (toolCalls.some(
              (call) => call.invalid || call.providerExecuted || !layoutCalls.has(call.toolCallId),
            ) ||
              (toolCalls.some((call) => call.toolName === editLayout) &&
                (toolCalls.length !== 1 || reason !== 'tool-calls')))
          ) {
            layout.failed = true
          }
          const first = toolCalls.find(
            ({ toolName }) =>
              toolName === OPEN_PAGE ||
              toolName === APPLY_FILTERS ||
              toolName === 'navigateToPage' ||
              pageRunTools.has(toolName) ||
              toolName === 'cancelClarification' ||
              toolName === 'proposeChange' ||
              isAiWriteTool(registry, toolName),
          )
          const action =
            first &&
            toolCalls.length === 1 &&
            isAiWriteTool(registry, first.toolName) &&
            recoverableErrors.has(first.toolCallId)
              ? undefined
              : first
          handoffState.requested ||= Boolean(action) || layout.editing
          for (const { toolName, toolCallId, invalid } of toolCalls) {
            if (!verifiedTools.has(toolName)) {
              continue
            }
            if (toolName === 'queryDocuments') {
              const failure = recoverableErrors.get(toolCallId)
              if (invalid && !documentsStarted) {
                documentsStarted = true
                documentAttempts++
              }
              if (
                failure?.code === 'INVALID_INPUT' &&
                ![...calls.values()].some((c) => c.part.type === 'tool-queryDocuments')
              ) {
                documentError = failure
                if (documentAttempts === 1 && stepNumber + 1 < env.AI_MAX_STEPS) {
                  documentsStarted = false
                  continue
                }
              } else if (!invalid && !calls.has(toolCallId)) {
                continue
              }
            }
            verificationRequests.add(toolName)
          }
          handoffState.verifyAnswer = verificationRequests.size > 0
          guardStop ||=
            Boolean(action) ||
            // 新协议由服务端直接说明样本不足。旧端保留带样本数与总数的只读工具结果。
            (turn.navigationTaskId !== undefined && handoffState.truncated) ||
            (layout.editing &&
              (layout.failed || !!layout.question || layout.draft?.complete === true)) ||
            handoffState.verifyAnswer
          const errors = new Set(
            content.flatMap((part) =>
              part.type === 'tool-error' ||
              (part.type === 'tool-result' && recoverableErrors.has(part.toolCallId))
                ? [part.toolCallId]
                : [],
            ),
          )
          const { hasInput, hasOutput, stepInput, stepOutput, stepEstimated } = resolveStepUsage(
            usage,
            stepReserves.get(stepNumber),
            windowStats.estInput,
            turn.model.maxOutputTokens,
          )
          if (stepEstimated) {
            usageEstimated = true
          }
          const hit = aiCacheReadUsage(usage) ?? usage.inputTokenDetails.cacheReadTokens
          if (stepNumber < env.AI_MAX_STEPS) {
            steps[stepNumber] = {
              i: stepNumber,
              outcome: 'completed',
              finish: reason,
              tools: toolNames.slice(0, 6),
              ...(toolNames.length > 6 && { toolsTruncated: toolNames.length - 6 }),
              errs: errors.size,
              in: hasInput ? stepInput : null,
              cacheIn: hit ?? null,
              out: hasOutput ? stepOutput : null,
              ...(stepEstimated && { estimated: true }),
              ms: elapsed(),
            }
          }
          stepUsageCount.reported += 1
          inputTokens += stepInput
          outputTokens += stepOutput
          const settledExit = await Effect.runPromiseExitWith(context)(
            turn.quota.settleStep(stepNumber, stepInput + stepOutput),
          )
          if (Exit.isFailure(settledExit)) {
            guardStop = true
            layout.failed = true
            recordBoundary(wide, Cause.squash(settledExit.cause), 'prepare')
          }
          // 多步工具调用会反复计入历史输入，上下文只取最后一步。
          contextUsedTokens =
            reason === 'error' || stepEstimated ? undefined : stepInput + stepOutput
          if (hit !== undefined) {
            cacheReadTokens = (cacheReadTokens ?? 0) + hit
          }
          finishReason = storedFinishReason(reason)
          if (continuation) {
            // 审批已经独立提交。续写不能发起其他操作，也不能改变已核定的业务结论。
            guardStop = true
            return
          }
          // SDK 可在供应商仍输出同一步的后续调用时启动 execute。所有页面动作和写卡均延迟到整步结算后。
          if (!action) {
            if (
              layout.editing &&
              layout.draft &&
              !layout.failed &&
              toolCalls[0]?.toolName === editLayout
            ) {
              if (signal.aborted || Exit.isFailure(settledExit)) {
                layout.failed = true
                guardStop = true
                return
              }
              await run(withCurrentAiAuthority(assertCurrentAiTurn(turn)), { signal })
              writer.write({
                type: 'data-workbench-preview',
                data: { requestId: turn.assistantId, definition: layout.draft.definition },
                transient: true,
              })
            }
            return
          }
          if (
            layout.editing ||
            (!isAiWriteTool(registry, action.toolName) && !budget.takeTool()) ||
            aiActionDisabled(action.toolName) ||
            action.providerExecuted ||
            action.invalid ||
            toolCalls.length !== 1 ||
            reason !== 'tool-calls' ||
            signal.aborted ||
            Exit.isFailure(settledExit) ||
            !turn.definitions.some((def) => def.name === action.toolName) ||
            (isAiWriteTool(registry, action.toolName)
              ? !staged.has(action.toolCallId)
              : toolPromises.has(action.toolCallId)) ||
            pageSources.has(action.toolCallId)
          ) {
            if (!signal.aborted && !layout.editing) {
              handoff(
                turn.answerOnly
                  ? (await blockedAction()) +
                      (action.toolName === 'proposeChange' ? '未创建提案。' : '')
                  : '本次操作未通过核验，请单独说明要执行的动作。',
              )
            }
            return
          }
          const current = await Effect.runPromiseExitWith(context)(
            withCurrentAiAuthority(assertCurrentAiTurn(turn)),
            { signal },
          )
          if (Exit.isFailure(current)) {
            recordBoundary(wide, Cause.squash(current.cause), 'prepare')
            finishReason = 'error'
            signal.throwIfAborted()
            handoff('本轮操作已停止。请核对登录状态、权限和会话后重新发起。')
            return
          }
          const { toolName, toolCallId, input } = action
          // 在消费原澄清指针前核对完整操作。错误的建议不能创建新卡或冒领上一次预填。
          if (
            (isAiWriteTool(registry, toolName) &&
              !matchesWriteTarget(toolName, input, turn.intent)) ||
            (toolName === FORM_TOOL &&
              !matchesPageForm(
                turn.intent,
                turn.formTask?.pathname,
                input,
                turn.reply?.type === 'form',
                turn.formSource,
              )) ||
            (toolName === 'cancelClarification' && !turn.cancelPending) ||
            (toolName === DISABLE_SELECTION_TOOL && !matchesDisableSelection(turn.intent))
          ) {
            handoff('未能核对本轮的操作对象或字段，未发起操作。请明确说明操作和完整目标。')
            return
          }
          if (toolName === OPEN_PAGE || toolName === APPLY_FILTERS) {
            await applyPage(toolName, input, toolCallId)
            return
          }
          if (!(await consumePending())) {
            handoff('待答任务已过期，请重新说明目标。')
            return
          }
          if (toolName === 'cancelClarification') {
            handoff('已取消上次待确认的操作。')
            return
          }
          if (isAiWriteTool(registry, toolName)) {
            try {
              const card = await run(
                withCurrentAiAuthority(
                  proposeAiWriteTool(turn, toolName, input, toolCallId, [...resultSources]),
                ),
                { signal },
              )
              sendToolOutput(toolName, toolCallId, { kind: 'card', card })
              handoff('请核对待审批的操作，尚未执行。')
            } catch (failure) {
              const error = await recordToolFailure(toolName, toolCallId, input, failure, signal)
              sendToolOutput(toolName, toolCallId, { kind: 'recoverable_error', error })
            }
            return
          }
          if (toolName === 'proposeChange') {
            const proposal = action
            const change = z
              .strictObject({ change: ProposedChangeSchema })
              .safeParse(proposal.input).data?.change
            const request = turn.proposalRequest
            if (
              !request ||
              !change ||
              request.forbidden?.includes(proposalScope(change)) ||
              !matchesProposalTarget(change, request.intent, turn.suppliedIds, turn.approvals)
            ) {
              handoff('未能核对本轮的操作对象或范围，未创建提案。请明确说明操作和完整目标。')
              return
            }
            const receipt = await run(
              withCurrentAiAuthority(proposeCurrentChange(turn, change, proposal.toolCallId)),
              { signal },
            )
            signal.throwIfAborted()
            writer.write({ type: 'data-proposal', data: { id: receipt.id }, transient: true })
            output.sendText(
              'proposal-handoff',
              receipt.state === 'pending'
                ? '已提出变更，尚未执行。请在管理台「受控操作」核对差异和处理进度。'
                : '已定位原操作回执，请在管理台「受控操作」核对处理进度。未重复提交。',
            )
            return
          }
          const request = action
          if (pageRunTools.has(toolName)) {
            const selecting = request.toolName === USER_SELECTION_TOOL
            const usage = {
              modelCalls: stepUsageCount.started,
              tokens: inputTokens + outputTokens,
              estimated: usageEstimated,
            }
            if (request.toolName === FORM_TOOL) {
              if (!turn.formTask) {
                reportGenerationFailure()
                return
              }
              if (
                turn.formTask.pathname === '/system/notices' &&
                z.strictObject({ ask: z.literal(true) }).safeParse(request.input).success
              ) {
                await clarify({ type: 'form', draftRevision: turn.formTask.draftRevision })
                handoff('请补充公告的标题和正文，我会填入原页面，交给你核对，不会保存。')
                return
              }
              if (
                !registry.getPage(turn.formTask.pathname)?.form?.schema.safeParse(request.input)
                  .success
              ) {
                return
              }
              const page = await run(
                withCurrentAiAuthority(
                  startFormRun(turn.formTask, request.input, turn.chatSource, {
                    budgetMs: Math.min(5000, budget.remainingMs()),
                  }),
                ).pipe(
                  withStepBudget(budget),
                  Effect.catch((error) =>
                    turn.formTask?.requireReference && error.code === 'CONFLICT'
                      ? Effect.succeed(null)
                      : Effect.fail(error),
                  ),
                ),
                { signal },
              )
              signal.throwIfAborted()
              if (!page) {
                handoff('无法核实最新公告规范或任务状态，未预填或保存。请核对资料及目标后重试。')
                return
              }
              writer.write({ type: 'data-form-run', data: page, transient: true })
              handoff('已请求原页面预填，尚未保存。请在表单核对后决定是否保存。')
              return
            }
            if (request.toolName === DISABLE_SELECTION_TOOL) {
              if (
                !turn.disableTask ||
                turn.suppliedIds.length ||
                !disableSelectionGoal.safeParse(request.input).success
              ) {
                reportGenerationFailure()
                return
              }
              const page = await run(
                withCurrentAiAuthority(startDisableSelection(turn.disableTask)),
                { signal },
              )
              signal.throwIfAborted()
              writer.write({ type: 'data-disable-selection', data: page, transient: true })
              handoff('请回到原用户页核对完整名单并指定复核人。尚未提交或停用账号。')
              return
            }
            const page = selecting
              ? await run(startUserSelection(turn, request.input, usage), { signal })
              : await run(startChatRun(turn, request.input, usage), { signal })
            signal.throwIfAborted()
            writer.write({
              type: selecting ? 'data-user-selection' : 'data-page-run',
              data: page,
              transient: true,
            })
            handoff(
              selecting
                ? '已发送筛选条件，请在用户页查看选择核对结果。'
                : '已将核对结果发往当前字典页，请在页面查看进度。',
            )
          }
        },
      })
      const chunks = generation.toUIMessageStream({
        onError: providerFailureMessage,
        redactToolErrors: true,
        generateMessageId: () => turn.assistantId,
        sendReasoning: turn.model.supportsReasoning,
        sendFinish: false,
      })
      for await (const chunk of chunks) {
        switch (chunk.type) {
          case 'error':
            finishReason = 'error'
            reportGenerationFailure()
            break
          case 'abort':
            finishReason = 'aborted'
            contextUsedTokens = undefined
            if (!continuation) {
              writer.write({ type: 'abort' })
            }
            break
          default:
            if (
              !continuation ||
              chunk.type === 'start' ||
              chunk.type === 'start-step' ||
              chunk.type === 'finish-step'
            ) {
              output.forward(chunk)
            }
        }
      }
      if (continuation && !signal.aborted && !report.failed) {
        output.flush(false, continuation)
      } else if (
        !handoffState.requested &&
        !handoffState.verifyAnswer &&
        !signal.aborted &&
        !report.failed
      ) {
        if (budget.usage.denied && !turn.checkDocuments && !verifyBusiness) {
          handoff('本轮工具额度或执行时间已用完，请缩小范围后重试。')
        } else if (documentError || verifyBusiness || (turn.checkDocuments && !turn.needsReceipt)) {
          handoffState.verifyAnswer = true
        } else if (turn.restriction && turn.needsReceipt) {
          handoff(await blockedAction())
        } else {
          output.flush(handoffState.truncated)
        }
      }
    }
    try {
      if (!initial) {
        throw new Error('AI 上下文预算不足')
      }
      signal.throwIfAborted()
      if (turn.local) {
        await answerLocally()
        finishReason = 'stop'
      } else if (turn.repeatedApproval) {
        handoff('请核对原审批记录，本轮未重复发起。如需另行办理，请明确开始新任务。')
        finishReason = 'stop'
      } else if (turn.reply?.type === 'expired') {
        handoff('没有匹配的待答任务，或页面已发生变化。请重新说明目标和条件。')
        finishReason = 'stop'
      } else {
        // 改口已经在写入用户消息的事务内作废待答指针。
        if (turn.cancelPending) {
          cancelled = true
          writer.write({ type: 'data-clarification-cleared', data: {}, transient: true })
        }
        await generateResponse(initial)
      }
      if (layout.editing && !signal.aborted && !report.failed) {
        await layoutQueue
        const { draft, callId } = layout
        if (
          draft?.complete &&
          callId &&
          !layout.failed &&
          !aiActionDisabled(editLayout) &&
          canCommitLayout() &&
          (await consumePending())
        ) {
          const exit = await Effect.runPromiseExitWith(context)(
            commitAiWorkbench(turn, draft, callId, [...resultSources], signal),
            { signal },
          )
          if (Exit.isSuccess(exit)) {
            resultSources.add(exit.value.id)
            writer.write({
              type: 'data-workbench-receipt',
              data: exit.value.receipt,
              transient: true,
            })
            handoff('已保存并选用新的工作台。')
          } else if (!lifecycle.disconnected.aborted) {
            const error = Cause.squash(exit.cause)
            // 即使提交应答中断，也只按请求标识查证，不再执行编辑。
            const verified = await run(withCurrentAiAuthority(workbenchReceipt(turn.assistantId)), {
              signal,
            })
            if (verified) {
              writer.write({ type: 'data-workbench-receipt', data: verified, transient: true })
              handoff('已核实工作台版本已保存。')
            } else {
              if (error instanceof AppError && error.code === 'OPTIMISTIC_LOCK_CONFLICT') {
                writer.write({
                  type: 'data-workbench-conflict',
                  data: {
                    requestId: randomUUID(),
                    sourceVersionId: draft.base.versionId,
                    presetRevision: draft.base.presetRevision,
                    revision: draft.base.revision,
                    edits: draft.edits,
                    mode: 'history',
                  },
                  transient: true,
                })
              }
              await recordToolFailure(editLayout, callId, {}, error, signal)
              handoff(
                error instanceof AppError && error.status === 409
                  ? '当前工作台已变更，本次未保存。请查看最新版本后再修改。'
                  : '工作台保存结果尚未核实。请先查看版本记录，暂勿重复提交。',
              )
              finishReason = 'error'
            }
          }
        } else if (layout.question && draft && !layout.failed) {
          await clarify({ ...layout.question.goal, revision: draft.base.revision })
          handoff(layout.question.question)
        } else if (layout.failed || callId) {
          handoff('工作台修改未完成，未生成新版本。请核对卡片和调整要求。')
          finishReason = 'error'
        } else {
          handoff('未修改工作台。请明确要调整的卡片与布局，暂不支持目录外的组件。')
        }
      }
      // 工具卡先到达，再发出经业务规则核定的结论。只在成功完成时发送，避免错误时续写。
      if (
        handoffState.verifyAnswer &&
        !handoffState.requested &&
        !signal.aborted &&
        !report.failed
      ) {
        // 补齐资料及明确的业务查询。模型传错目标时保留失败，不能自行更换主体。
        if (turn.checkDocuments || verificationRequests.has('queryDocuments')) {
          await completeChecks()
        }
        await run(withCurrentAiAuthority(assertCurrentAiTurn(turn)), { signal })
        const answers = [...calls.values()].flatMap(({ finalAnswer }) =>
          finalAnswer ? [finalAnswer] : [],
        )
        const unavailable = turn.checkAccess
          ? '本轮未能取得可核实的结论，请明确成员、目标记录和操作，并检查当前权限。'
          : turn.checkExport
            ? '本轮未能取得可核实的结论，请明确要核实的导出任务 ID，并检查当前权限。'
            : turn.checkMenu || verificationRequests.has('diagnoseMenuAccess')
              ? '本轮未能取得可核实的结论，请明确要核实的成员和菜单，并检查当前权限。'
              : turn.checkNotice || verificationRequests.has('getNoticeStatus')
                ? '本轮未能取得可核实的结论，请明确要核实的公告 ID，并检查当前权限。'
                : '本轮未能取得可核实的结论，请检查查询目标和当前权限。'
        const missing = (name: string) =>
          ![...calls.values()].some(
            ({ part, finalAnswer }) => part.type === 'tool-' + name && finalAnswer,
          )
        const missingDocuments =
          (turn.checkDocuments || !!documentError) && missing('queryDocuments')
        const documentGap =
          documentError?.message ??
          (!registry.getReadTool('queryDocuments')
            ? '当前环境未启用知识库。'
            : !turn.model.supportsTools
              ? '当前模型不能查询资料。可以先查看知识库目录。'
              : !verifiedTools.has('queryDocuments')
                ? '当前无法使用资料查询，请先查看可读目录。'
                : budget.usage.denied
                  ? '本轮资料查询额度已用完，请缩小范围后重试。'
                  : '资料查询暂时不可用，请稍后再试。')
        independentDraft = Boolean(
          (turn.checkDocuments || verificationRequests.has('queryDocuments')) &&
          requestsApplicationDraft(turn.intent),
        )
        if (independentDraft && !answers.some((answer) => answer.includes(applicationDraft))) {
          answers.push(applicationDraft)
        }
        output.sendText(
          'verified-answer',
          [
            [...new Set(answers)].join('\n\n'),
            missingDocuments && documentGap,
            ((!answers.length && !missingDocuments) || businessChecks.some(missing)) && unavailable,
            turn.needsReceipt && turn.restriction,
          ]
            .filter(Boolean)
            .join('\n\n'),
        )
      }
    } catch (error) {
      if (!signal.aborted) {
        failStep(error, 'provider')
        reportGenerationFailure()
      }
      finishReason = signal.aborted ? 'aborted' : 'error'
    } finally {
      await Promise.allSettled(toolPromises.values())
      if (signal.aborted) {
        abortStep()
        finishReason = 'aborted'
      }
      if (continuation && finishReason === 'aborted' && !report.failed) {
        writer.write({
          type: 'data-continuation',
          data: { message: '审批已提交，模型续写已中断' },
          transient: true,
        })
      }
      const content = output.content()
      const stored: AiJson[] = [...content, ...[...calls.values()].map(({ part }) => part)]
      if (stepUsageCount.started > stepUsageCount.reported) {
        // 供应商未完成计量。按当前未结算步骤的完整预留处理，不能用已展示正文推算生成用量。
        const fallbackIn = tokenCount(windowStats.estInput)
        const fallbackOut = tokenCount(turn.model.maxOutputTokens)
        inputTokens += fallbackIn
        outputTokens += fallbackOut
        usageEstimated = true
        const settledExit = await Effect.runPromiseExitWith(context)(
          turn.quota.settleStep(stepIndex, fallbackIn + fallbackOut),
        )
        if (Exit.isFailure(settledExit)) {
          recordBoundary(wide, Cause.squash(settledExit.cause), 'prepare')
        }
      }
      if (contextUsedTokens !== undefined && !report.failed && !signal.aborted) {
        stored.push({
          type: 'context-usage',
          modelId: turn.model.id,
          usedTokens: contextUsedTokens,
        })
      }
      const saved = await Effect.runPromiseExitWith(context)(
        finishAiChat(
          turn,
          {
            parts: stored,
            searchText: content
              .filter(({ type }) => type === 'text')
              .map(({ text }) => text)
              .join(''),
            sourceExecutionIds: [...resultSources],
            finishReason,
            inputTokens,
            outputTokens,
          },
          cacheReadTokens,
          usageEstimated,
          independentDraft,
        ),
      )
      // finishAiChat 先写入模型、终态及用量；受限的步骤明细必须最后追加。
      const aiStop = {
        steps: steps.length,
        maxSteps: env.AI_MAX_STEPS,
        hitMax: steps.length >= env.AI_MAX_STEPS,
        guardStop,
        aborted: signal.aborted || finishReason === 'aborted',
      }
      wide?.addFields({
        aiStop,
        aiContext: windowStats,
        aiToolUsage: budget.usage,
        aiReplay: turn.replayStats,
        ...(preferenceUsage.candidates && { aiPreferenceUsage: preferenceUsage }),
        ...(env.NODE_ENV !== 'production' && {
          aiDevMeta: {
            projVer: AI_SNAPSHOT_PROJECTION_VERSION,
            redactRules: turn.redactRulesCount,
            redactHits,
          },
        }),
        aiSteps: steps,
      })
      if (Exit.isFailure(saved)) {
        recordBoundary(wide, Cause.squash(saved.cause), 'prepare')
        if (continuation) {
          writer.write({
            type: 'data-continuation',
            data: { message: '审批已提交，续写保存失败' },
            transient: true,
          })
        } else {
          writer.write({ type: 'error', errorText: 'AI 会话保存失败' })
        }
      }
      // 响应仍可能因背压留在发送缓冲区，生成落库后断连也必须刷出这次请求。
      if (!lifecycle.disconnected.aborted) {
        lifecycle.disconnected.addEventListener(
          'abort',
          () => {
            wide?.addField('aiStop', { ...aiStop, aborted: true })
            void Promise.resolve()
              .then(lifecycle.emitDisconnected)
              .catch((error: unknown) => {
                recordBoundary(wide, error, 'prepare')
              })
          },
          { once: true },
        )
      }
    }
    writer.write({ type: 'finish' })
  }

  lifecycle.deferDisconnectEvent()
  return createUIMessageStream({
    onError: (error) => {
      recordBoundary(wide, error, 'provider')
      return providerErrorMessage
    },
    execute: ({ writer }) =>
      trace.getTracer('verluma-http').startActiveSpan('POST /api/ai/chat', async (span) => {
        try {
          await executeTurn(writer)
        } finally {
          lifecycle.onStreamDone?.()
          span.end()
          if (lifecycle.disconnected.aborted) {
            await lifecycle.emitDisconnected()
          }
        }
      }),
  })
}

function streamDecision(
  decision: AiDecision,
  modelOptions: Parameters<typeof prepareAiContinuation>[2],
  ai: AiServiceShape,
  context: Context.Context<StreamContext>,
  lifecycle: StreamLifecycle,
) {
  const { env, wide, disconnected } = lifecycle
  const run = Effect.runPromiseExitWith(context)
  return createUIMessageStream({
    onError: (error) => {
      recordBoundary(wide, error, 'prepare')
      return providerErrorMessage
    },
    execute: async ({ writer }) => {
      let merged = false
      try {
        const receiptExit = await run(withCurrentAiAuthority(aiDecisionReceipt(decision)), {
          signal: disconnected,
        })
        const {
          conversationId,
          id: executionId,
          toolName,
          approvalStatus,
          executionStatus,
        } = decision.execution
        if (Exit.isFailure(receiptExit)) {
          recordBoundary(wide, Cause.squash(receiptExit.cause), 'prepare')
        }
        const receipt = Exit.isSuccess(receiptExit)
          ? receiptExit.value
          : {
              conversationId,
              executionId,
              toolName,
              approvalStatus,
              executionStatus,
              resultSummary: null,
            }
        writer.write({ type: 'data-execution', data: receipt, transient: true })
        if (!decision.changed || disconnected.aborted) {
          writer.write({ type: 'finish' })
          return
        }

        const signal = generationSignal(lifecycle)
        const prepared = await run(
          prepareAiContinuation(decision, receipt, modelOptions, env, signal),
          {
            signal,
          },
        )
        if (Exit.isFailure(prepared)) {
          recordBoundary(
            wide,
            signal.aborted ? signal.reason : Cause.squash(prepared.cause),
            'prepare',
            lifecycle.shutdownSignal,
          )
          const error = Option.getOrUndefined(Exit.findErrorOption(prepared))
          writer.write({
            type: 'data-continuation',
            data: {
              message:
                error?.code === 'VALIDATION_ERROR' || error?.code === 'CONFLICT'
                  ? error.message
                  : '审批已提交，模型续写失败',
            },
            transient: true,
          })
          writer.write({ type: 'finish' })
          return
        }
        merged = true
        writer.merge(
          streamTurn(prepared.value, ai, signal, context, lifecycle, prepared.value.receiptAnswer),
        )
      } finally {
        if (!merged) {
          lifecycle.onStreamDone?.()
        }
      }
    },
  })
}

export async function aiPlugin(app: FastifyInstance, options: AiPluginOptions): Promise<void> {
  const origins = new Set(
    [options.env.ADMIN_ORIGIN, options.env.APP_PUBLIC_URL].map(normalizeOrigin),
  )
  app.post('/api/ai/chat', async (request, reply) => {
    const traceId = getReplyTraceId(reply)
    if (!isCookieCsrfAllowed(request, origins)) {
      return sendHttpError(reply, { code: 'FORBIDDEN', message: '请求来源校验失败', traceId })
    }
    const headers = toWebHeaders(request)
    headers.delete('authorization')
    if (
      !headers.get('cookie') ||
      options.auth.hasCredential?.(request.headers, 'cookie') === false
    ) {
      return sendHttpError(reply, { code: 'UNAUTHORIZED', traceId })
    }

    const wide = options.getWideEvent?.(request)
    const base = wideEventContext(
      Context.makeUnsafe<AppRouterServices>(options.baseContext.mapUnsafe),
      wide,
    )
    const disconnected = new AbortController()
    const abortIfClosed = () => {
      if (!reply.raw.writableFinished) {
        disconnected.abort()
      }
    }
    reply.raw.once('close', abortIfClosed)
    // Fastify 的原始请求在完整 POST 请求体读完后也会触发 close。只将未完整接收的请求转为流中断。
    const requestSignal = request.signal
    const abortIncompleteRequest = () => {
      if (!request.raw.complete) {
        disconnected.abort()
      }
    }
    if (requestSignal.aborted) {
      abortIncompleteRequest()
    } else {
      requestSignal.addEventListener('abort', abortIncompleteRequest, { once: true })
    }
    const authenticated = await Effect.runPromiseExitWith(base)(
      Effect.gen(function* () {
        const session = yield* options.auth.getSession(headers, (cookies) => {
          reply.header('set-cookie', cookies)
        })
        if (!session) {
          return yield* appError('UNAUTHORIZED')
        }
        wide?.set({ userId: session.userId })
        if (Option.isNone(Context.getOption(options.baseContext, DbService))) {
          return yield* appError('INTERNAL_SERVER_ERROR')
        }
        const user = yield* loadPrincipalFromDb(session.userId, true)
        if (user?.mustChangePassword) {
          return yield* appError('PASSWORD_CHANGE_REQUIRED')
        }
        if (
          user &&
          !user.twoFactorEnabled &&
          requiresTwoFactor(user, Option.getOrUndefined(yield* Effect.serviceOption(EnvService)))
        ) {
          return yield* appError('TWO_FACTOR_REQUIRED')
        }
        const requestContext: RequestContext = {
          traceId,
          ipAddress: (request.ip as string | undefined) ?? null,
          userAgent: request.headers['user-agent'] ?? null,
          authMode: 'cookie',
          sessionId: session.sessionId,
          user,
        }
        const actor = yield* authorizeAction('ai:use').pipe(
          Effect.provideService(CurrentRequestContext, requestContext),
        )
        return { requestContext, actor }
      }),
      { signal: disconnected.signal },
    )
    const reject = (
      exit: Exit.Failure<unknown, ReturnType<typeof appError> | CapacityUnavailable>,
      signal?: AbortSignal,
    ) => {
      const error =
        Option.getOrUndefined(Exit.findErrorOption(exit)) ?? appError('INTERNAL_SERVER_ERROR')
      recordBoundary(
        wide,
        signal?.aborted ? signal.reason : error,
        'prepare',
        options.shutdownSignal,
      )
      if (error._tag === 'CapacityUnavailable') {
        return sendHttpError(reply, { code: error.code, traceId })
      }
      return sendHttpError(reply, {
        status: error.status,
        code: error.code,
        message: error.status < 500 ? error.message : '服务暂时不可用，请稍后重试',
        traceId,
      })
    }
    if (Exit.isFailure(authenticated)) {
      return reject(authenticated)
    }
    const { actor, requestContext } = authenticated.value
    wide?.set({ departmentId: actor.departmentId ?? undefined })
    const parsed = chatRequestSchema.safeParse(request.body)
    if (!parsed.success) {
      return sendHttpError(reply, { code: 'VALIDATION_ERROR', traceId })
    }

    const context = Context.add(
      Context.add(base, CurrentActor, actor),
      CurrentRequestContext,
      requestContext,
    )
    const ai = Context.get(context, AiService)
    const env = Context.get(context, AiEnvService)
    if (typeof reply.raw.socket?.setTimeout === 'function') {
      reply.raw.socket.setTimeout(0)
    }

    const input = parsed.data
    const run = Effect.runPromiseExitWith(context)
    if (input.trigger === 'provide-page-context') {
      const provided = await run(provideAiBrowserPage(input), { signal: disconnected.signal })
      return Exit.isFailure(provided) ? reject(provided) : reply.code(204).send()
    }

    const maybeSseHub = Context.getOption(context, SseHubService)
    let unsubscribeSession: (() => void) | undefined
    if (Option.isSome(maybeSseHub)) {
      const unsub = maybeSseHub.value.subscribe(actor.id, () => undefined, {
        sessionId: requestContext.sessionId,
        onDisconnect: () => {
          disconnected.abort(new DOMException('会话已撤销', 'AbortError'))
        },
        onRecheck: () => {
          void Effect.runPromiseExitWith(context)(verifyAiSessionActive()).then((exit) => {
            if (Exit.isFailure(exit) || !exit.value) {
              disconnected.abort(new DOMException('会话已撤销', 'AbortError'))
            }
          })
        },
      })
      if (!unsub) {
        return sendHttpError(reply, {
          code: 'RATE_LIMITED',
          message: '实时会话监听数已达上限，请关闭多余连接后重试',
          traceId,
        })
      }
      unsubscribeSession = unsub
    }
    // 登记 Hub 订阅后立即回库复核会话存活，关闭“撤会话广播已发、订阅刚建立”的竞态窗口。
    const sessionCheckExit = await run(verifyAiSessionActive(), { signal: disconnected.signal })
    if (Exit.isFailure(sessionCheckExit)) {
      unsubscribeSession?.()
      return reject(sessionCheckExit)
    }
    if (!sessionCheckExit.value) {
      unsubscribeSession?.()
      return sendHttpError(reply, { code: 'UNAUTHORIZED', traceId })
    }

    const lifecycle: StreamLifecycle = {
      env,
      wide,
      disconnected: disconnected.signal,
      shutdownSignal: options.shutdownSignal,
      deferDisconnectEvent: () => deferWideEventOnDisconnect(request),
      emitDisconnected: () =>
        emitWideEventOnce(request, reply.raw.headersSent ? reply.raw.statusCode : undefined),
      onStreamDone: unsubscribeSession,
    }
    let stream: ReturnType<typeof streamTurn>
    if (input.trigger === 'submit-message') {
      const signal = generationSignal(lifecycle)
      const prepared = await run(prepareAiChat(input, env, signal), { signal })
      if (Exit.isFailure(prepared)) {
        unsubscribeSession?.()
        return reject(prepared, signal)
      }
      reply.header('X-Ai-Conversation-Id', prepared.value.conversation.id)
      stream = streamTurn(prepared.value, ai, signal, context, lifecycle)
    } else {
      const decision = await run(decideAiTool(input), { signal: disconnected.signal })
      if (Exit.isFailure(decision)) {
        unsubscribeSession?.()
        return reject(decision)
      }
      reply.header('X-Ai-Conversation-Id', decision.value.conversation.id)
      stream = streamDecision(decision.value, input, ai, context, lifecycle)
    }

    const response = createUIMessageStreamResponse({ stream, keepAliveMs: 15_000 })
    for (const [key, value] of response.headers) {
      reply.header(key, value)
    }
    return reply.send(response.body)
  })
}
