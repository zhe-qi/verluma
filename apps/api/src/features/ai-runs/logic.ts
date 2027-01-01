import { match } from 'ts-pattern'
import { z } from 'zod'

import {
  assessCreationReceipt,
  checkedReview,
  reviewStamp,
  type ReviewRequirement,
} from '#shared/ai/task-requirements'
import type { Evidence } from '#shared/context-needs'
import {
  AiFormFieldsSchema,
  FormRunResultSchema,
  AiRunProgressSchema,
  AiRunSchema,
  CreateDictTypeInputSchema,
  IsoDateTimeSchema,
  UuidSchema,
  type AiRun,
  type ContinueAiRunInput,
} from '@verluma/contract'

const { code, name } = CreateDictTypeInputSchema.shape

const receiptWindowSchema = z.strictObject({
  startedAt: IsoDateTimeSchema,
  count: z.int().positive(),
})

const chatSourceSchema = z.strictObject({
  conversationId: UuidSchema,
  source: UuidSchema,
  version: z.int().positive(),
})
export type ChatSource = z.infer<typeof chatSourceSchema>

export const FORM_TOOL = 'prefillPageForm'
export const formStateSchema = FormRunResultSchema.extend({
  type: z.literal('pageForm'),
  chatSource: chatSourceSchema.optional(),
  pathname: z.string(),
  draftRevision: z.int().nonnegative(),
  session: z.string(),
  fields: AiFormFieldsSchema,
  operationId: UuidSchema.optional(),
  submitted: z.literal(true).optional(),
  checked: checkedReview.optional(),
  receiptWindow: receiptWindowSchema.optional(),
})
export type FormState = z.infer<typeof formStateSchema>

export const USER_SELECTION_TOOL = 'selectDisabledUsers'
export const selectionGoal = z.strictObject({ departmentName: z.string().trim().min(1).max(100) })
export const DICT_PAGE_TOOL = 'inspectDictionary'
export const dictPageDescription =
  '用户要求打开字典类型详情或“先查，缺失再预填”时，第一步只调用本工具。已内置精确查询，存在则打开，缺失且 prefill 为 true 才预填。无需先查编码或读指引。“名称（编码）”须同时填写 name 和 code。订单状态默认 order_status。等待页面回执，不提交。'

export const goalSchema = z.strictObject({
  code: code.nullable().describe('明确指定的完整编码，未知或多个候选时为 null'),
  name: name
    .nullable()
    .describe('用户给出的类型名称，包括括号前的名称，不含查询指令和括号。未知时为 null'),
  prefill: z.boolean().describe('仅在用户明确要求缺失时填写新增表单时为 true'),
})

// 执行预算仅供查重与打开复查。保存对账按分钟单独限流，每个尝试仅保留最近一次核对。
export const goalLimit = 3
export const readLimit = goalLimit * 2 + 2
export const referenceLimit = goalLimit * 2
const goalVersion = z.int().positive().max(goalLimit)
const readSchema = z.strictObject({
  tool: z.literal('findDictTypeByCode'),
  version: z.literal(1),
  callId: UuidSchema,
  code,
  goalVersion,
  purpose: z.enum(['occupancy', 'creation']),
  receiptId: UuidSchema.optional(),
  observedAt: IsoDateTimeSchema,
  recordId: UuidSchema.nullable(),
  traceId: z.string().min(1),
  durationMs: z.int().nonnegative(),
})
export const runStateSchema = z.strictObject({
  authorityHash: z.string().length(64),
  session: z.string().length(64),
  conversationId: UuidSchema.optional(),
  chatSource: chatSourceSchema.optional(),
  // 首版任务只留下操作号。新任务不得用未绑定任务号的普通新增收据完成对账。
  confirmSave: z.literal(true).optional(),
  modelId: z.string().min(1),
  egressPolicyId: z.string().min(1),
  previousCallId: UuidSchema.optional(),
  operationId: UuidSchema.optional(),
  reference: z
    .strictObject({
      required: z.boolean(),
      mandatory: z.literal(true).optional(),
      name: name.nullable().optional(),
      checks: z.int().nonnegative().max(referenceLimit),
      generation: z.string().min(1).max(256).optional(),
      checked: reviewStamp.optional(),
      reservation: z.strictObject({ id: UuidSchema, until: IsoDateTimeSchema }).optional(),
    })
    .optional(),
  goalVersion,
  goalStartedAt: IsoDateTimeSchema,
  saves: z
    .array(
      AiRunProgressSchema.shape.saves.element.extend({
        startedAt: IsoDateTimeSchema,
        // 旧任务换目标时仅保留既有保存尝试的原号查账资格。
        legacy: z.literal(true).optional(),
        runId: UuidSchema.optional(),
        lastCheck: readSchema.optional(),
        recordId: UuidSchema.optional(),
        operationId: UuidSchema.optional(),
      }),
    )
    .max(goalLimit),
  activeLimitMs: z.int().positive().optional(),
  prefill: z.boolean(),
  action: AiRunSchema.shape.action,
  usage: z.strictObject({
    modelCalls: z.int().min(1).max(10),
    tokens: z.int().nonnegative(),
    estimated: z.boolean(),
    activeMs: z.int().nonnegative(),
  }),
  reads: z.array(readSchema).max(readLimit),
  receiptWindow: receiptWindowSchema.optional(),
})
export const selectionStateSchema = runStateSchema
  .pick({
    authorityHash: true,
    session: true,
    activeLimitMs: true,
    conversationId: true,
    modelId: true,
    egressPolicyId: true,
    usage: true,
  })
  .extend({
    type: z.literal('disabledUsers'),
    messageCount: z.int().positive(),
    departmentId: UuidSchema,
    digest: z.string(),
    verified: z.boolean(),
    count: z.int().min(0).max(100),
  })
export type SelectionState = z.infer<typeof selectionStateSchema>
export type RunState = z.infer<typeof runStateSchema>
export type RunRead = RunState['reads'][number]
export type SaveAttempt = RunState['saves'][number]

/** 查重是当时的历史前提。当前保存还须回读本人的原始创建记录，页面上报的 ID 只作待核对目标。 */
export function assessDictCreation(
  state: Pick<RunState, 'authorityHash' | 'reads'>,
  attempt: SaveAttempt,
  id: string,
) {
  const initial = state.reads.find(
    (read) => read.goalVersion === attempt.goalVersion && read.purpose === 'occupancy',
  )
  const latest = state.reads.at(-1)
  const subject = state.authorityHash
  const evidence: Evidence[] = []
  function observation(read: RunRead, needId: string, matches: boolean): Evidence {
    return {
      id: read.callId,
      kind: 'observation',
      needId,
      condition: needId,
      verdict: matches ? 'supports' : 'refutes',
      precision: 'exact',
      subject,
      scope: read.code,
      goalVersion: read.goalVersion,
      observedAt: read.observedAt,
      validFrom: attempt.startedAt,
      invalidated: Temporal.Instant.compare(read.observedAt, attempt.startedAt) < 0,
    }
  }
  if (initial) {
    evidence.push(observation(initial, 'vacantAtLookup', initial.recordId === null))
  }
  if (latest?.purpose === 'creation' && latest.recordId) {
    evidence.push(observation(latest, 'createdByActor', latest.recordId === id))
    if (latest.receiptId) {
      evidence.push({
        ...observation(latest, 'operation', latest.receiptId === attempt.operationId),
        id: latest.receiptId,
        kind: 'receipt',
      })
    }
  }
  return assessCreationReceipt(
    {
      subject,
      scope: attempt.code,
      goalVersion: attempt.goalVersion,
      at: latest?.observedAt ?? attempt.startedAt,
      checked: latest?.purpose === 'creation' ? ['createdByActor', 'operation'] : [],
    },
    evidence,
    [{ id: 'vacantAtLookup', accepts: ['observation'], onGap: 'stop' }],
  )
}

// 两个任务的核对主题由服务端声明。公告只核对草稿操作规范，不将标题、正文和受众带入检索。
export function dictReview(
  code: string,
  name: string | null,
  goalVersion: number,
): ReviewRequirement {
  return {
    query: ['字典类型', code, name, '的编码与维护规范'].filter(Boolean).join(' '),
    readings: [code, name, '字典类型', '编码'].filter((s): s is string => !!s),
    goalVersion,
  }
}

export function noticeReview(goalVersion: number): ReviewRequirement {
  return { query: '公告草稿创建规范', readings: ['公告', '草稿'], goalVersion }
}

/** 页面丢失响应时只知道保存可能已经发出，保留旧调用号，不能以新目标的回执冲销。 */
export function unresolvedSave(state: RunState, attemptId: string): RunState {
  if (
    state.action.type !== 'awaitSave' ||
    state.saves.some((save) => save.goalVersion === state.goalVersion)
  ) {
    return state
  }
  const attempt: SaveAttempt = {
    attemptId,
    operationId: state.operationId,
    status: 'unknown',
    code: state.action.code,
    goalVersion: state.goalVersion,
    startedAt: state.goalStartedAt,
  }
  return { ...state, saves: [...state.saves, attempt] }
}

// 只兜底一个明确的“名称（编码）”。不从任意句子截取名称，也不由名称反推编码。
function explicitPair(intent: string) {
  const pair =
    /^(?:(?:请)?(?:帮我)?(?:查一下|查询|查找|核对|查)\s*)?([\p{Script=Han}]{1,100})\s*(?:（\s*([\w.:-]+)\s*）|\(\s*([\w.:-]+)\s*\))(?=[，,。？！?!\s]|$)/u.exec(
      intent.trim(),
    )
  if (!pair || /[（(]/.test(intent.trim().slice(pair[0].length))) {
    return null
  }
  const pairedCode = code.safeParse(pair[2] ?? pair[3]).data
  const pairedName = name.safeParse(pair[1]).data
  return pairedCode && pairedName ? { code: pairedCode, name: pairedName } : null
}

/** 试点只认可用户给出的完整编码或明确约定的业务别名，不能把模型猜测当成唯一键。 */
export function resolveGoal(intent: string, proposal: unknown) {
  const parsed = goalSchema.safeParse(proposal)
  if (!parsed.success) {
    return null
  }
  const pair = explicitPair(intent)
  const labelled = /(?:编码|代码)\s*(?:为|是|[=:：])?\s*["“「']?([\w.:-]+)/u.exec(intent)?.[1]
  const requested = pair?.code ?? code.safeParse(labelled).data
  const goal = parsed.data.code ?? requested ?? null
  // 每个独立编码都是候选，不依据分隔符或下划线猜测哪个更可信。CSV 只在末尾独立出现时是格式。
  const candidates = intent
    .replace(/\s+CSV\s*$/i, '')
    .replace(
      /\b(?:verify|review|check)\s+(?:the\s+)?(?:policy|policies|rules?|documents?|guidelines?|standards?|documentation|(?:编码)?(?:制度|规范|规则|手册|政策|资料|文档|条款))(?=[，,。;；\s]|$)/gi,
      '',
    )
  const tokens = new Set(
    candidates.split(/[^A-Za-z0-9_.:-]+/).filter((part) => code.validate(part)),
  )
  const subject = intent
    .trim()
    .replace(
      /^(?:(?:请|帮我|麻烦|仅|只|核对|查询|查找|查一下|查看|查|有没有|有无|确认|一下|字典类型|字典)\s*)+/u,
      '',
    )
  const order = /^订单状态(?:字典)?(?=[，,。；;？！?!（(\s]|$)/u.test(subject)
  const names = [...intent.matchAll(/([\p{Script=Han}]+)\s*[（(]\s*[\w.:-]+\s*[）)]/gu)]
  const ambiguous =
    tokens.size > 1 ||
    names.length > 1 ||
    (!!requested && requested !== goal) ||
    (tokens.size === 1 && (!goal || !tokens.has(goal))) ||
    (order && !requested && goal !== 'order_status')
  const explicit = !!goal && (tokens.has(goal) || goal === requested)
  const verifiedCode = !ambiguous && (explicit || (order && goal === 'order_status')) ? goal : null

  // “查未支付，编码为 paid”中名称属于用户提供的完整字段，模型截成“支付”不能改变草稿。
  const named =
    labelled &&
    /^(?:名称(?:为|是|[=:：])?)?([\p{Script=Han}]{1,100})\s*[，,；;]\s*(?:编码|代码)/u.exec(
      subject,
    )?.[1]
  const explicitName =
    named && !/或|以及|还是|并且|名称|编码|代码/.test(named) ? name.safeParse(named).data : null
  const denied = intent
    .split(/[，,。；;！？!?\n]/u)
    .some((part) =>
      /(?:不要|不再|不用|不必|无需|禁止|不准|不得|先不|暂不|别|请勿|取消|怎么|如何|只需查询|仅查询|\b(?:never|don't|do not|no)\b).*(?:填|\bfill\b)/i.test(
        part,
      ),
    )
  const prefill =
    !denied &&
    /预填|填(?:好|写|入|表)|帮我填|\b(?:pre-?fill|fill (?:in|out))\b/i.test(intent) &&
    !/(?:能否|可否|可不可以|能不能|有哪些|是否|请问|讲解|解释|介绍|如何|怎么).*填|填[^，,。！？]*?(?:什么|条件|要求|流程|方法|步骤|吗|？|\?)/.test(
      intent,
    ) &&
    !/(?:只|仅)(?:需|要)?(?:查|核对|解释)|取消(?:原|本次|这个|上次)?(?:操作|任务|申请)/.test(intent)
  return {
    code: verifiedCode,
    name: verifiedCode ? (pair?.name ?? explicitName ?? (order ? '订单状态' : null)) : null,
    prefill,
  }
}

export function afterLookup(read: RunRead, draftName: string | null): AiRun['action'] {
  if (read.recordId) {
    return { type: 'open', code: read.code, id: read.recordId }
  }
  return draftName
    ? { type: 'draft', code: read.code, name: draftName }
    : { type: 'done', code: read.code, result: 'notFound' }
}

/** 先确定合法事件及是否要读库，旧回执、错误 ID 和乱序回执不得消耗工具额度。 */
type Transition =
  | { kind: 'lookup'; code: string; name: string }
  | { kind: 'waive'; code: string; name: string | null }
  | { kind: 'replace'; code: string; name: string; prefill: boolean }
  | { kind: 'submit'; receipt: Extract<ContinueAiRunInput['receipt'], { type: 'submitting' }> }
  | { kind: 'discard'; operationId: string }
  | { kind: 'close'; attemptId: string }
  | { kind: 'uncertain'; code: string }
  | { kind: 'reconcile'; attemptId: string; id?: string }
  | { kind: 'recheck'; code: string }
  | { kind: 'verify'; code: string; id: string }
  | { kind: 'advance'; action: AiRun['action'] }
  | { kind: 'reject' }

export function acceptReceipt(
  action: AiRun['action'],
  receipt: ContinueAiRunInput['receipt'],
): Transition {
  if (receipt.type === 'closeUnverified') {
    return action.type === 'done'
      ? { kind: 'close', attemptId: receipt.attemptId }
      : { kind: 'reject' }
  }
  if (receipt.type === 'reconcile') {
    return action.type === 'done'
      ? { kind: 'reconcile', attemptId: receipt.attemptId, id: receipt.id }
      : { kind: 'reject' }
  }
  if (receipt.type === 'changeGoal') {
    return { kind: 'replace', code: receipt.code, name: receipt.name, prefill: receipt.prefill }
  }
  if (receipt.type === 'inspectReference' || receipt.type === 'confirmReference') {
    // 这两项需在事务外复查资料，不能通过普通状态迁移确认。
    return { kind: 'reject' }
  }
  if (receipt.type === 'waiveReference') {
    return action.type === 'reference' && action.status !== 'waive'
      ? { kind: 'advance', action: { ...action, status: 'waive' } }
      : { kind: 'reject' }
  }
  if (receipt.type === 'confirmWaiver') {
    return action.type === 'reference' && action.status === 'waive'
      ? { kind: 'waive', code: action.code, name: action.name }
      : { kind: 'reject' }
  }
  if (action.type === 'done') {
    return { kind: 'reject' }
  }
  return match(receipt)
    .returnType<Transition>()
    .with({ type: 'cancelled' }, { type: 'blocked' }, ({ type }) =>
      action.type === 'awaitSave'
        ? { kind: 'uncertain', code: action.code }
        : { kind: 'advance', action: { type: 'done', result: type } },
    )
    .with({ type: 'submitting' }, (event) =>
      action.type === 'awaitSave' && action.code === event.values.code
        ? { kind: 'submit', receipt: event }
        : { kind: 'reject' },
    )
    .with({ type: 'discardDraft' }, ({ operationId }) =>
      action.type === 'awaitSave' ? { kind: 'discard', operationId } : { kind: 'reject' },
    )
    .with({ type: 'resume' }, () =>
      action.type === 'reference'
        ? { kind: 'advance', action: { ...action, status: 'pending' } }
        : action.type === 'clarify'
          ? { kind: 'advance', action }
          : { kind: 'recheck', code: action.code },
    )
    .with({ type: 'clarified' }, ({ code, name }) =>
      action.type === 'clarify' ? { kind: 'lookup', code, name } : { kind: 'reject' },
    )
    .with({ type: 'opened' }, ({ id }) =>
      action.type === 'open' && action.id === id
        ? { kind: 'advance', action: { type: 'done', result: 'opened', code: action.code } }
        : { kind: 'reject' },
    )
    .with({ type: 'drafted' }, () =>
      action.type === 'draft'
        ? { kind: 'advance', action: { type: 'awaitSave', code: action.code } }
        : { kind: 'reject' },
    )
    .with({ type: 'saved' }, ({ id }) =>
      action.type === 'awaitSave' ? { kind: 'verify', code: action.code, id } : { kind: 'reject' },
    )
    .with({ type: 'saveUnknown' }, () =>
      action.type === 'awaitSave' ? { kind: 'uncertain', code: action.code } : { kind: 'reject' },
    )
    .exhaustive()
}
