import { match } from 'ts-pattern'
import { z } from 'zod'

import {
  AiFormFieldsSchema,
  FormRunResultSchema,
  AiRunSchema,
  CreateDictTypeInputSchema,
  UuidSchema,
  type AiRun,
  type ContinueAiRunInput,
} from '@verluma/contract'

const { code, name } = CreateDictTypeInputSchema.shape

export const FORM_TOOL = 'prefillPageForm'
export const formStateSchema = FormRunResultSchema.extend({
  type: z.literal('pageForm'),
  pathname: z.string(),
  draftRevision: z.int().nonnegative(),
  session: z.string(),
  fields: AiFormFieldsSchema,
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

export const runStateSchema = z.strictObject({
  authorityHash: z.string().length(64),
  conversationId: UuidSchema.optional(),
  modelId: z.string().min(1),
  egressPolicyId: z.string().min(1),
  previousCallId: UuidSchema.optional(),
  activeLimitMs: z.int().positive().optional(),
  prefill: z.boolean(),
  action: AiRunSchema.shape.action,
  usage: z.strictObject({
    modelCalls: z.int().min(1).max(10),
    tokens: z.int().nonnegative(),
    estimated: z.boolean(),
    activeMs: z.int().nonnegative(),
  }),
  reads: z
    .array(
      z.strictObject({
        tool: z.literal('findDictTypeByCode'),
        version: z.literal(1),
        callId: UuidSchema,
        code,
        recordId: UuidSchema.nullable(),
        traceId: z.string().min(1),
        durationMs: z.int().nonnegative(),
      }),
    )
    .max(2),
})
export const selectionStateSchema = runStateSchema
  .pick({
    authorityHash: true,
    activeLimitMs: true,
    conversationId: true,
    modelId: true,
    egressPolicyId: true,
    usage: true,
  })
  .extend({
    type: z.literal('disabledUsers'),
    departmentId: UuidSchema,
    digest: z.string(),
    verified: z.boolean(),
    count: z.int().min(0).max(100),
  })
export type SelectionState = z.infer<typeof selectionStateSchema>
export type RunState = z.infer<typeof runStateSchema>
export type RunRead = RunState['reads'][number]

// 只兜底一个明确的“名称（编码）”。不从任意句子截取名称，也不由名称反推编码。
function pairedName(intent: string, expectedCode: string) {
  const pair =
    /^(?:(?:请)?(?:帮我)?(?:查一下|查询|查找|核对|查)\s*)?([\p{Script=Han}]{1,100})\s*(?:（\s*([\w.:-]+)\s*）|\(\s*([\w.:-]+)\s*\))(?=[，,。？！?!\s]|$)/u.exec(
      intent.trim(),
    )
  if (
    !pair ||
    (pair[2] ?? pair[3]) !== expectedCode ||
    /[（(]/.test(intent.trim().slice(pair[0].length))
  ) {
    return null
  }
  return name.safeParse(pair[1]).data ?? null
}

/** 试点只认可用户给出的完整编码或明确约定的业务别名，不能把模型猜测当成唯一键。 */
export function resolveGoal(intent: string, proposal: unknown) {
  const parsed = goalSchema.safeParse(proposal)
  if (!parsed.success) {
    return null
  }
  const goal = parsed.data
  const tokens = intent.split(/[^A-Za-z0-9_.:-]+/).filter((part) => code.validate(part))
  const order = goal.code === 'order_status' && intent.includes('订单状态')
  const explicit = goal.code && tokens.includes(goal.code)
  // 业务别名只作缺省值。若用户给出了其他编码，不能以模型选出的一个候选代替澄清。
  const ambiguous = tokens.some((token) => token !== goal.code && (order || /[_.:-]/.test(token)))
  const verifiedCode = !ambiguous && (explicit || order) ? goal.code : null
  return {
    code: verifiedCode,
    name: goal.name
      ? intent.includes(goal.name)
        ? goal.name
        : null
      : verifiedCode && pairedName(intent, verifiedCode),
    prefill: goal.prefill,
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
  | { kind: 'recheck'; code: string }
  | { kind: 'verify'; code: string; id: string }
  | { kind: 'advance'; action: AiRun['action'] }
  | { kind: 'reject' }

export function acceptReceipt(
  action: AiRun['action'],
  receipt: ContinueAiRunInput['receipt'],
): Transition {
  if (action.type === 'done') {
    return { kind: 'reject' }
  }
  return match(receipt)
    .returnType<Transition>()
    .with({ type: 'cancelled' }, { type: 'blocked' }, ({ type }) => ({
      kind: 'advance',
      action: { type: 'done', result: type },
    }))
    .with({ type: 'resume' }, () =>
      action.type === 'clarify'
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
    .exhaustive()
}
