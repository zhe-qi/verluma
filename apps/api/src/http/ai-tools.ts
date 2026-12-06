import { dynamicTool, jsonSchema, type ToolSet } from 'ai'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { estimateAiTokens, type AiJson } from '#features/ai/logic'
import { type AiCapabilityRegistryShape } from '#shared/ai-capabilities'
import { AppError } from '#shared/errors'
import {
  AI_PAGE_READ_TOOL,
  AiNavigationSchema,
  AiPageReadTargetSchema,
  AiActionableToolErrorSchema,
  AiToolExecutionOutputSchema,
  type AiActionableToolError,
  type AiToolExecutionOutput,
  type Permission,
} from '@verluma/contract'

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
  ) => Promise<AiToolExecutionOutput>,
  readPage: (
    input: unknown,
    toolCallId: string,
    signal: AbortSignal | undefined,
  ) => Promise<AiJson>,
  modelOutput?: (toolCallId: string) => AiJson | undefined,
): ToolSet {
  return Object.fromEntries(
    definitions.map(({ name, description, schema, riskTier }) => [
      name,
      riskTier === 'client'
        ? dynamicTool({ description, inputSchema: jsonSchema(schema) })
        : riskTier === 'browser-read'
          ? dynamicTool({
              description,
              inputSchema: jsonSchema(schema),
              execute: (input, { toolCallId, abortSignal }) =>
                readPage(input, toolCallId, abortSignal),
            })
          : dynamicTool({
              description,
              inputSchema: jsonSchema(schema),
              execute: (input, { toolCallId, abortSignal }) =>
                execute(name, input, toolCallId, abortSignal),
              toModelOutput: ({ output, toolCallId }) => ({
                type: 'json',
                value: match(AiToolExecutionOutputSchema.parse(output))
                  .with({ kind: 'card' }, ({ card }) =>
                    riskTier === 'read' && card.visibility === 'current'
                      ? (modelOutput?.(toolCallId) ??
                        registry.getReadTool(name)?.projectForModel(card.result, redactFields)
                          .value ??
                        null)
                      : null,
                  )
                  .with({ kind: 'recoverable_error' }, ({ error }) => ({ ok: false, ...error }))
                  .exhaustive(),
              }),
            }),
    ]),
  )
}

export function describeAiTools(
  registry: AiCapabilityRegistryShape,
  allowed: ReadonlySet<Permission>,
  browserPageRead = false,
) {
  const read = registry.listReadTools().flatMap((tool) => {
    const schema = tool.inputSchema(allowed)
    return schema
      ? [{ name: tool.name, description: tool.description, schema, riskTier: 'read' as const }]
      : []
  })
  const canUse = allowed.has('ai:use')
  const write = registry.listWriteTools().flatMap((tool) =>
    canUse && allowed.has('ai:mutate') && allowed.has(tool.permission)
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
  const definitions = [...read, ...write]
  const pagePathnames = registry
    .listPages()
    .filter((page) => allowed.has(page.permission))
    .map((page) => page.pathname)
  const clientTools =
    canUse && pagePathnames.length > 0
      ? [
          {
            name: 'navigateToPage',
            description: '用户明确要求打开管理台页面时才调用，可附带列表筛选条件。',
            schema: z.toJSONSchema(
              z.strictObject({
                pathname: z.enum(pagePathnames),
                search: AiNavigationSchema.shape.search,
              }),
              { io: 'input' },
            ),
            riskTier: 'client' as const,
          },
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
  return [...definitions, ...clientTools].sort((a, b) =>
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
