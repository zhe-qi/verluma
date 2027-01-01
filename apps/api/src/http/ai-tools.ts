import process from 'node:process'

import { dynamicTool, jsonSchema, type ToolSet } from 'ai'
import { match } from 'ts-pattern'
import { z } from 'zod'

import {
  FORM_TOOL,
  USER_SELECTION_TOOL,
  selectionGoal,
  DICT_PAGE_TOOL,
  dictPageDescription,
  goalSchema,
} from '#features/ai-runs/logic'
import { editLayout, listComponents, readLayout, layoutTools } from '#features/ai/ai.logic'
import { estimateAiTokens, type AiJson } from '#features/ai/logic'
import { requiredActions } from '#features/proposals/logic'
import { newProposalsEnabled } from '#features/proposals/ports'
import { type AiCapabilityRegistryShape } from '#shared/ai/capabilities'
import type { ExportToolInputs } from '#shared/controlled-export'
import { AppError } from '#shared/errors'
import {
  ProposedChangeSchema,
  isPermission,
  AI_PAGE_READ_TOOL,
  AiPageReadTargetSchema,
  AiActionableToolErrorSchema,
  AiToolExecutionOutputSchema,
  type AiActionableToolError,
  type AiToolExecutionOutput,
  type Permission,
  type AI_TOOL_RISK_TIERS,
} from '@verluma/contract'

import { hasDepartmentScope } from '../composition/scope-mode.gen.ts'
import { pageActions } from './ai-page-action.ts'

type AiToolDefinition = {
  name: string
  riskTier: (typeof AI_TOOL_RISK_TIERS)[number] | 'browser-read'
  description: string
  schema: Record<string, unknown>
}

export function aiToolTokens(definitions: readonly AiToolDefinition[]) {
  return estimateAiTokens(definitions) + definitions.length * 64
}

// 小窗口只压缩发往模型的字段注解和长度限制，保留所有工具、字段、枚举和必填项。
// 实际执行仍由各工具的原始契约校验。properties 中的业务字段名不能当作 Schema 关键字删除。
export function fitAiTools(definitions: AiToolDefinition[], capacity: number) {
  if (aiToolTokens(definitions) < capacity * 0.7) {
    return definitions
  }
  const annotations = new Set([
    '$schema',
    'description',
    'default',
    'pattern',
    'format',
    'minimum',
    'maximum',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'examples',
    'title',
  ])
  function compact(value: unknown, properties = false): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => compact(item))
    }
    if (!value || typeof value !== 'object') {
      return value
    }
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) =>
        !properties && annotations.has(key)
          ? []
          : [[key, compact(item, !properties && key === 'properties')]],
      ),
    )
  }
  return definitions.map((tool) => ({
    ...tool,
    schema: compact(tool.schema) as typeof tool.schema,
  }))
}

export function buildAiTools(
  registry: AiCapabilityRegistryShape,
  definitions: readonly AiToolDefinition[],
  redactFields: ReadonlySet<string>,
  execute: (
    name: string,
    input: unknown,
    toolCallId: string,
    signal: AbortSignal | undefined,
  ) => Promise<AiToolExecutionOutput | null>,
  readPage: (
    input: unknown,
    toolCallId: string,
    signal: AbortSignal | undefined,
    name: string,
  ) => Promise<AiJson>,
  modelOutput?: (toolCallId: string) => AiJson | undefined,
  layout?: (
    name: string,
    input: unknown,
    callId: string,
    signal: AbortSignal | undefined,
  ) => Promise<AiJson>,
): ToolSet {
  return Object.fromEntries(
    definitions.map(({ name, description, schema, riskTier }) => [
      name,
      layout &&
      (name === listComponents ||
        name === readLayout ||
        (name === editLayout && riskTier === 'preference'))
        ? dynamicTool({
            description,
            inputSchema: jsonSchema(schema),
            execute: (input, { toolCallId, abortSignal }) =>
              layout(name, input, toolCallId, abortSignal),
          })
        : riskTier === 'client'
          ? dynamicTool({ description, inputSchema: jsonSchema(schema) })
          : riskTier === 'browser-read'
            ? dynamicTool({
                description,
                inputSchema: jsonSchema(schema),
                execute: (input, { toolCallId, abortSignal }) =>
                  readPage(input, toolCallId, abortSignal, name),
              })
            : dynamicTool({
                description,
                inputSchema: jsonSchema(schema),
                execute: (input, { toolCallId, abortSignal }) =>
                  execute(name, input, toolCallId, abortSignal),
                toModelOutput: ({ output, toolCallId }) => ({
                  type: 'json',
                  value:
                    output === null
                      ? null
                      : match(AiToolExecutionOutputSchema.parse(output))
                          .with({ kind: 'card' }, ({ card }) =>
                            riskTier === 'read' && card.visibility === 'current'
                              ? (modelOutput?.(toolCallId) ??
                                registry
                                  .getReadTool(name)
                                  ?.projectForModel(card.result, redactFields).value ??
                                null)
                              : null,
                          )
                          .with({ kind: 'recoverable_error' }, ({ error }) => ({
                            ok: false,
                            ...error,
                          }))
                          .exhaustive(),
                }),
              }),
    ]),
  )
}

export const DISABLE_SELECTION_TOOL = 'previewSelectedUsersForDisable'
export const disableSelectionGoal = z.strictObject({})

// 紧急关闭指定自动操作时仍保留授权查询、人工入口和已产生的业务回执。
export function aiActionDisabled(name: string) {
  const disabled = process.env['AI_DISABLED_ACTIONS']?.split(',').map((item) => item.trim())
  return Boolean(disabled?.includes('*') || disabled?.includes(name))
}

export function describeAiTools(...args: Parameters<typeof availableAiTools>): AiToolDefinition[] {
  return availableAiTools(...args).filter(
    (tool) =>
      tool.riskTier === 'read' || tool.riskTier === 'browser-read' || !aiActionDisabled(tool.name),
  )
}

export function availableChanges(
  allowed: ReadonlySet<Permission>,
  approvals: boolean,
  csv = false,
) {
  return ProposedChangeSchema.options.filter(
    (schema) =>
      (schema.shape.kind.value !== 'disable' || approvals) &&
      (schema.shape.kind.value !== 'export' || csv) &&
      requiredActions(schema.shape.kind.value, false).every(
        (action) => isPermission(action) && allowed.has(action),
      ),
  )
}

function availableAiTools(
  registry: AiCapabilityRegistryShape,
  allowed: ReadonlySet<Permission>,
  browserPageRead = false,
  dictView = false,
  selectionView = false,
  options?: {
    approvals: boolean
    exportInputs?: ExportToolInputs
    preview: boolean
    formPath?: string
    pageProtocol?: 2
    pending?: boolean
    cancelPending?: boolean
    answerOnly?: boolean
    allowPreview?: boolean
    allowReferenceCheck?: boolean
  },
) {
  if (!allowed.has('ai:use')) {
    return []
  }
  const onlyRead = Boolean(options?.answerOnly)
  const preview =
    !onlyRead &&
    options?.preview &&
    options.approvals &&
    newProposalsEnabled() &&
    allowed.has('ai:mutate') &&
    requiredActions('disable', false).every((action) => isPermission(action) && allowed.has(action))
      ? [
          {
            name: DISABLE_SELECTION_TOOL,
            description:
              '只在明确要求停用用户页手工勾选的账号时单独调用。仅请求原页面预览，用户亲自核对并指定复核人。禁止声称已提交或完成。',
            schema: z.toJSONSchema(disableSelectionGoal, { io: 'input' }),
            riskTier: 'client' as const,
          },
        ]
      : []
  const page = options?.formPath ? registry.getPage(options.formPath) : undefined
  const forms =
    (!onlyRead ||
      options?.allowPreview ||
      (options?.allowReferenceCheck && page?.pathname === '/system/notices')) &&
    !dictView &&
    page?.form &&
    allowed.has(page.permission) &&
    allowed.has(page.form.permission)
      ? [
          {
            name: FORM_TOOL,
            description:
              page.title +
              '：' +
              page.form.description +
              '。只预填当前页，不保存。' +
              (page.pathname === '/system/notices' ? '缺少内容时传 ask=true 追问。' : ''),
            schema: z.toJSONSchema(
              page.pathname === '/system/notices' && page.form.schema instanceof z.ZodObject
                ? page.form.schema.partial().extend({ ask: z.literal(true).optional() })
                : page.form.schema,
              { io: 'input' },
            ),
            riskTier: 'client' as const,
          },
        ]
      : []
  const read = registry.listReadTools().flatMap((tool) => {
    const schema = tool.inputSchema(allowed)
    if (!schema) {
      return []
    }
    const guide = tool.stepGuide?.(allowed)
    const description = guide ? tool.description + '\n' + guide : tool.description
    return [{ name: tool.name, description, schema, riskTier: 'read' as const }]
  })
  const allowChanges = !onlyRead
  const write = registry.listWriteTools().flatMap((tool) => {
    const schema = tool.name === 'createExportJob' ? options?.exportInputs?.schema : tool.schema
    if (
      !schema ||
      !allowChanges ||
      legacyWriteBlocked(tool.name) ||
      !allowed.has('ai:mutate') ||
      !allowed.has(tool.permission)
    ) {
      return []
    }
    return [
      {
        name: tool.name,
        description: `${tool.description}（需人工审批）`,
        schema: z.toJSONSchema(schema, { io: 'input' }),
        riskTier: 'write' as const,
      },
    ]
  })
  const pages = registry.listPages().filter((page) => allowed.has(page.permission))
  const pagePathnames = pages.map((page) => page.pathname)
  const layout = pagePathnames.includes('/dashboard')
    ? layoutTools(allowed).filter((tool) => !onlyRead || tool.riskTier === 'read')
    : []
  const cancel =
    options?.pending && (!onlyRead || options.cancelPending)
      ? [
          {
            name: 'cancelClarification',
            description: '仅当用户取消或放弃上次待确认任务时单独调用。独立提问直接回答，保留待办。',
            riskTier: 'client' as const,
            schema: z.toJSONSchema(z.strictObject({})),
          },
        ]
      : []
  const definitions = [...read, ...write, ...layout, ...preview, ...forms, ...cancel]
  const changes = availableChanges(allowed, !!options?.approvals, options?.exportInputs?.csv)
  const proposalTools =
    allowChanges && newProposalsEnabled() && allowed.has('ai:mutate') && changes.length
      ? [
          {
            name: 'proposeChange',
            riskTier: 'client' as const,
            description:
              '仅用户明确要求变更时单独提出一项操作，等待管理台决定。notice 仅按已核实的公告 ID 修改现有草稿的标题或正文，不能发布或修改受众。item 为已有类型下新增普通字典项，' +
              (changes.some(({ shape }) => shape.kind.value === 'export')
                ? 'export 为按明确状态及关键词（无则空串）导出字典 CSV，'
                : '') +
              'disable 仅接受用户明确提供的完整账号 ID 列表，禁止从样本推断全选。不可声称已执行。',
            schema: z.toJSONSchema(z.strictObject({ change: z.union(changes) }), { io: 'input' }),
          },
        ]
      : []
  const actions =
    browserPageRead && options?.pageProtocol === 2 && !onlyRead ? pageActions(pages) : []
  const clientTools =
    pagePathnames.length > 0
      ? [
          ...(!onlyRead &&
          selectionView &&
          hasDepartmentScope &&
          pagePathnames.includes('/system/users') &&
          allowed.has('user:write')
            ? [
                {
                  name: USER_SELECTION_TOOL,
                  description:
                    '仅在明确要求筛选并全选某部门停用账号时单独调用，原样提供部门名称或编码。最多 100 人，只勾选，不修改账号。部门有歧义时先澄清。',
                  schema: z.toJSONSchema(selectionGoal, { io: 'input' }),
                  riskTier: 'client' as const,
                },
              ]
            : []),
          ...((!onlyRead || options?.allowReferenceCheck || options?.allowPreview) &&
          dictView &&
          pagePathnames.includes('/system/dicts') &&
          allowed.has('dict:read') &&
          read.some(({ name }) => name === 'findDictTypeByCode')
            ? [
                {
                  name: DICT_PAGE_TOOL,
                  description: dictPageDescription,
                  schema: z.toJSONSchema(goalSchema, { io: 'input' }),
                  riskTier: 'client' as const,
                },
              ]
            : []),
          ...actions,
          ...(browserPageRead
            ? [
                {
                  name: AI_PAGE_READ_TOOL,
                  description:
                    '仅当问题依赖页面筛选或选中项时调用。点名页面时指定路径。省略路径读取提问时的页面。页面没有可读状态时返回 unavailable。',
                  schema: z.toJSONSchema(
                    z.strictObject({
                      pathname: z.enum(pagePathnames).optional().describe('省略时读取当前页面'),
                      field: AiPageReadTargetSchema.shape.field,
                    }),
                    { io: 'input' },
                  ),
                  riskTier: 'browser-read' as const,
                },
              ]
            : []),
        ]
      : []
  return [...definitions, ...clientTools, ...proposalTools].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )
}

export function isAiWriteTool(registry: AiCapabilityRegistryShape, name: string) {
  return Boolean(registry.getWriteTool(name))
}

export function failedToolPermission(
  registry: AiCapabilityRegistryShape,
  name: string,
  input: unknown,
): Permission {
  const write = registry.getWriteTool(name)
  if (write) {
    return write.permission
  }
  const read = registry.getReadTool(name)
  if (!read) {
    return 'ai:use'
  }
  try {
    return read.parse(input).permission
  } catch (error) {
    if (error instanceof z.ZodError) {
      return read.fallbackPermission
    }
    throw error
  }
}

export function classifyAiToolError(failure: unknown): AiActionableToolError {
  if (failure instanceof AppError) {
    const actionable = AiActionableToolErrorSchema.safeParse(failure.cause)
    if (
      actionable.success &&
      (actionable.data.code === 'AMBIGUOUS_MATCH' || actionable.data.code === 'INVALID_INPUT')
    ) {
      return actionable.data
    }
  }
  const code =
    failure instanceof z.ZodError
      ? 'VALIDATION_ERROR'
      : failure instanceof AppError
        ? failure.code
        : undefined
  return match(code)
    .returnType<AiActionableToolError>()
    .with(
      'VALIDATION_ERROR',
      'BAD_REQUEST',
      'INVALID_CURSOR',
      'INVALID_PARAM_VALUE',
      'UNPROCESSABLE_ENTITY',
      'EMPTY_PATCH',
      () => ({
        code: 'INVALID_INPUT',
        message: '工具参数无效',
        hint: '请核对参数名称、类型和 ID 格式后重试',
        retryable: true,
      }),
    )
    .with('NOT_FOUND', () => ({
      code: 'NOT_FOUND',
      message: '未找到可见目标',
      hint: '请核对目标后重试',
      retryable: true,
    }))
    .with(
      'FORBIDDEN',
      'DATA_SCOPE_DENIED',
      'TENANT_ACCESS_DENIED',
      'UNAUTHORIZED',
      'SESSION_EXPIRED',
      'ACCOUNT_DISABLED',
      'ACCOUNT_LOCKED',
      'PASSWORD_CHANGE_REQUIRED',
      () => ({
        code: 'PERMISSION_DENIED',
        message: '当前无权执行此操作',
        hint: '请使用当前权限可用的工具',
        retryable: true,
      }),
    )
    .with(
      'CONFLICT',
      'DEPENDENCY_IN_USE',
      'UNIQUE_VIOLATION',
      'STATE_TRANSITION_CONFLICT',
      'OPTIMISTIC_LOCK_CONFLICT',
      'IDEMPOTENCY_KEY_MISMATCH',
      'IDEMPOTENCY_IN_FLIGHT',
      () => ({
        code: 'CONFLICT',
        message: '目标状态已变更',
        hint: '请重新查询目标后重试',
        retryable: true,
      }),
    )
    .with('IMMUTABLE_RESOURCE', () => ({
      code: 'IMMUTABLE_RESOURCE',
      message: '此资源不允许修改',
      hint: '请选择允许修改的目标',
      retryable: true,
    }))
    .otherwise(() => ({
      code: 'UNAVAILABLE',
      message: '服务暂时不可用，请稍后重试',
      retryable: false,
    }))
}

export function legacyWriteBlocked(name: string) {
  return (
    process.env['AGENT_WRITES'] !== undefined &&
    process.env['AGENT_WRITES'] !== 'off' &&
    ['setUserStatus', 'upsertDictItem', 'createExportJob'].includes(name)
  )
}
