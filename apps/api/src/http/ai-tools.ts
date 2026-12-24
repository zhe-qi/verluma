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
import {
  classifyPageIntent,
  editLayout,
  listComponents,
  readLayout,
  layoutTools,
} from '#features/ai/ai.logic'
import { estimateAiTokens, type AiJson } from '#features/ai/logic'
import { requiredActions } from '#features/proposals/logic'
import { newProposalsEnabled } from '#features/proposals/ports'
import { type AiCapabilityRegistryShape } from '#shared/ai-capabilities'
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
} from '@verluma/contract'

import { hasDepartmentScope } from '../composition/scope-mode.gen.ts'
import { OPEN_PAGE, pageActions } from './ai-page-action.ts'

type AiToolDefinition = ReturnType<typeof describeAiTools>[number]

export function aiToolTokens(definitions: readonly AiToolDefinition[]) {
  return estimateAiTokens(definitions) + definitions.length * 64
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

// 只有本轮明确要求批量停用才允许为完整 ID 名单发起预览，状态询问不能创建提案。
export function requestsDisable(text: string) {
  const command = text.trim().replace(/^(?:请|麻烦)?(?:帮我|替我|给我)?/, '')
  return (
    !/[?？吗么]|如何|是否|能否|可否|查询|看看|多少|哪些|几个|不|别|勿|取消|禁止|预览|解释|假如|如果|why|how|do not|don't/i.test(
      command,
    ) &&
    /^(?:批量|全部|统一)?(?:停用|禁用)(?!的)|^(?:把|将).+(?:批量|全部|统一)?(?:停用|禁用)[。！!]*$|^(?:please )?(?:disable|deactivate)\b/i.test(
      command,
    )
  )
}

export function describeAiTools(...args: Parameters<typeof availableAiTools>) {
  return availableAiTools(...args).filter(
    (tool) =>
      tool.riskTier === 'read' || tool.riskTier === 'browser-read' || !aiActionDisabled(tool.name),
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
    selected: boolean
    preview: boolean
    intent: string
    prefill: boolean
    formPath?: string
    pageProtocol?: 2
    sourcePathname?: string | null
    answerOnly?: boolean
  },
) {
  const policy = classifyPageIntent(options?.intent ?? '')
  const onlyRead = options?.answerOnly || policy.answerOnly
  const command = options?.intent.trim().replace(/^(?:请|麻烦)?(?:帮我|替我|给我)?/, '') ?? ''
  // 手工名单只交给当前页面。即使缺少权限或混用来源，也不能回退到读样本、自动勾选或其他写工具。
  if (!onlyRead && options?.selected) {
    return options.preview &&
      options.approvals &&
      newProposalsEnabled() &&
      allowed.has('ai:use') &&
      allowed.has('ai:mutate') &&
      requiredActions('disable', false).every(
        (action) => isPermission(action) && allowed.has(action),
      )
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
  }
  if (!onlyRead && options?.prefill && !dictView) {
    const page = options.formPath ? registry.getPage(options.formPath) : undefined
    return page?.form &&
      allowed.has('ai:use') &&
      allowed.has(page.permission) &&
      allowed.has(page.form.permission)
      ? [
          {
            name: FORM_TOOL,
            description: page.form.description,
            schema: z.toJSONSchema(page.form.schema, { io: 'input' }),
            riskTier: 'client' as const,
          },
        ]
      : []
  }
  const canUse = allowed.has('ai:use')
  // 前往工作台查看已有数据只需激活页面。不要并行查询组件目录或编辑偏好。
  if (
    canUse &&
    browserPageRead &&
    options?.pageProtocol === 2 &&
    !onlyRead &&
    !policy.stayHere &&
    !aiActionDisabled(OPEN_PAGE) &&
    !/不|别|勿|禁止|取消|算了|能否|是否|可否|吗|么/.test(command) &&
    /^(?:打开|进入|前往|去|切到|切换到|跳转到)(?:我的)?(?:工作台|概览看板|看板|首页)(?:[，,]?(?:查看|看看|看一下)[^，,。？！!?]*)?[。！!]*$/.test(
      command,
    )
  ) {
    const dashboard = registry.getPage('/dashboard')
    if (dashboard && allowed.has(dashboard.permission)) {
      // 这是同一注册页面明确的打开指令，无需模型再猜一次“工作台”对应哪个标题。
      return pageActions([dashboard], true).map((tool) => ({
        ...tool,
        openTarget: dashboard.pathname,
      }))
    }
  }
  // 单一状态的账号列表保留精确查询条件。组织分组统计不能用于后续列表筛选。
  const userList =
    /^(?:查(?:看|询)?|列出|列一下|找出)(?:(?:所有|全部)(?:可见)?的?)?(?:启用|停用|禁用)的?(?:账号|用户|账户)[。！!]*$/.test(
      command,
    )
  const read = registry.listReadTools().flatMap((tool) => {
    if (userList && tool.name === 'queryOrgMetrics') {
      return []
    }
    const schema = tool.inputSchema(allowed)
    return schema
      ? [{ name: tool.name, description: tool.description, schema, riskTier: 'read' as const }]
      : []
  })
  const selecting = policy.selection === 'select'
  const allowChanges =
    !onlyRead && !selecting && !options?.prefill && !policy.openOnly && !policy.stayHere
  const write = registry.listWriteTools().flatMap((tool) =>
    allowChanges &&
    !legacyWriteBlocked(tool.name) &&
    (!tool.acceptIntent || tool.acceptIntent(options?.intent ?? '')) &&
    canUse &&
    allowed.has('ai:mutate') &&
    allowed.has(tool.permission)
      ? [
          {
            name: tool.name,
            description: `${tool.description}（需人工审批）`,
            schema: z.toJSONSchema(tool.schema, { io: 'input' }),
            riskTier: 'write' as const,
          },
        ]
      : [],
  )
  const layout = layoutTools(allowChanges ? (options?.intent ?? '') : '', allowed)
  // 偏好变更只开放工作台目录，不能同时发起业务写入、审批或导航。
  if (layout.some((tool) => tool.riskTier === 'preference')) {
    return layout
  }
  const definitions = [...read, ...write, ...layout]
  const changes = ProposedChangeSchema.options.filter(
    (schema) =>
      (schema.shape.kind.value !== 'disable' ||
        (options?.approvals && requestsDisable(options.intent))) &&
      requiredActions(schema.shape.kind.value, false).every(
        (action) => isPermission(action) && allowed.has(action),
      ),
  )
  const proposalTools =
    allowChanges && newProposalsEnabled() && canUse && allowed.has('ai:mutate') && changes.length
      ? [
          {
            name: 'proposeChange',
            riskTier: 'client' as const,
            description:
              '仅用户明确要求变更时单独提出一项操作，等待管理台决定。notice 仅按已核实的公告 ID 修改现有草稿的标题或正文，不能发布或修改受众。item 为已有类型下新增普通字典项，export 为按明确状态及关键词（无则空串）导出字典 CSV，disable 仅接受用户明确提供的完整账号 ID 列表，禁止从样本推断全选。不可声称已执行。',
            schema: z.toJSONSchema(z.strictObject({ change: z.union(changes) }), { io: 'input' }),
          },
        ]
      : []
  const pages = registry.listPages().filter((page) => allowed.has(page.permission))
  const pagePathnames = pages.map((page) => page.pathname)
  const actions =
    browserPageRead && options?.pageProtocol === 2 && !onlyRead && !selecting && !options.prefill
      ? pageActions(
          pages.filter((page) => !policy.stayHere || page.pathname === options.sourcePathname),
          policy.openOnly,
        ).filter(({ name }) => name !== OPEN_PAGE || !policy.stayHere)
      : []
  const clientTools =
    canUse && pagePathnames.length > 0
      ? [
          ...(!onlyRead &&
          selecting &&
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
          ...(!onlyRead &&
          !selecting &&
          !policy.openOnly &&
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
    if (actionable.success && actionable.data.code === 'AMBIGUOUS_MATCH') {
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
