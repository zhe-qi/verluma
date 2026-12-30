import { Effect } from 'effect'
import { z } from 'zod'

import {
  DEFAULT_AI_RETENTION_DAYS,
  aiKeywordSchema,
  aiPaginationShape,
  aiTargetChangedError,
  defineReadTool,
  defineWriteTool,
  type AiCapabilityContribution,
  type AiJson,
  type AiPageForm,
} from '#shared/ai/capability-types'
import { updatePreview, type ProposalFormatSpec } from '#shared/ai/write-proposal'
import { appError, type AppError } from '#shared/errors'
import { parseConfiguredRetentionDays } from '#shared/log-retention'
import { CurrentActor } from '#shared/request-context'
import {
  AI_MUTABLE_PARAM_KEYS,
  ListParamsInputSchema,
  ParamSchema,
  ParamKeyInputSchema,
  UpdateParamInputSchema,
  UuidSchema,
  type UpdateParamInput,
} from '@verluma/contract'

import {
  AI_CONVERSATION_RETENTION_DAYS_KEY,
  isValidParamValue,
  sanitizeParamSnapshot,
} from './logic.ts'
import { findParamRepo } from './repo.ts'
import { getParam, getParamByKey, listParams, updateParam } from './service.ts'

const ACTION_LABEL = '更新白名单内系统参数的值或说明'

const aiParamPatchFields = {
  value: UpdateParamInputSchema.shape.value,
  description: UpdateParamInputSchema.shape.description,
}

/** 系统参数写工具入参：按参数 ID 或键名二选一定位，且必须提供待修改的值或说明。 */
const aiSystemParamPatchSchema = z
  .union([
    z.strictObject({
      id: UuidSchema,
      expectedUpdatedAt: UpdateParamInputSchema.shape.expectedUpdatedAt.optional(),
      ...aiParamPatchFields,
    }),
    z.strictObject({ key: ParamKeyInputSchema.shape.key, ...aiParamPatchFields }),
  ])
  .refine(
    ({ value, description }) => value !== undefined || description !== undefined,
    '必须提供参数值或说明',
  )

/** 参数提案的展示规则：更新卡按参数名与键名拼装显示名。 */
const proposalSpec = {
  fieldLabels: { value: '值', description: '说明' },
  updateNameFields: ['name', 'key'],
} satisfies ProposalFormatSpec

function isMutableAiParam(param: { key: string; isReadonly: boolean }) {
  return AI_MUTABLE_PARAM_KEYS.has(param.key) && !param.isReadonly
}

const submittedValue = z.strictObject({ value: ParamSchema.shape.value })
const paramDraft = submittedValue.extend({ key: z.enum([...AI_MUTABLE_PARAM_KEYS]) })

export const paramForm = {
  permission: 'param:write',
  description: '将明确指定的新值预填到可修改参数的编辑表单，等待用户手动保存。',
  schema: paramDraft,
  prepare: Effect.fnUntraced(function* (input: unknown) {
    const parsed = paramDraft.safeParse(input)
    if (!parsed.success) {
      return yield* appError('VALIDATION_ERROR')
    }
    const { key, value } = parsed.data
    const param = yield* getParam({ key }, false, true)
    if (!isMutableAiParam(param)) {
      return yield* appError('IMMUTABLE_RESOURCE', {
        resource: '系统参数',
        operation: '通过 AI 预填',
      })
    }
    if (!isValidParamValue(key, value, param.valueType)) {
      return yield* appError('INVALID_PARAM_VALUE', { key, valueType: param.valueType })
    }
    // 目标值来自本轮请求，绝不把数据库中的原值或整行传到页面任务。
    return { id: param.id, key, updatedAt: param.updatedAt, value }
  }),
  verify: Effect.fnUntraced(function* ({
    fields,
    id,
    updatedAt,
    values,
    startedAt,
  }: Parameters<AiPageForm['verify']>[0]) {
    const submitted = submittedValue.safeParse(values)
    if (!submitted.success || fields.id !== id || !fields.updatedAt) {
      return false
    }
    const actor = yield* CurrentActor
    const row = yield* findParamRepo({ id })
    return (
      row !== null &&
      row.key === fields.key &&
      isMutableAiParam(row) &&
      row.updatedBy === actor.id &&
      row.updatedAt.toString() === updatedAt &&
      Temporal.Instant.compare(row.updatedAt, fields.updatedAt) > 0 &&
      Temporal.Instant.compare(row.updatedAt, startedAt) >= 0 &&
      row.value === submitted.data.value
    )
  }),
} satisfies AiPageForm

// 旧快照可能已被字段策略裁掉公开标记，只有明确公开才允许保留原值。
function sanitizeStoredParam(value: AiJson): AiJson {
  if (Array.isArray(value)) {
    return value.map(sanitizeStoredParam)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'value' && value.isPublic !== true
        ? '[REDACTED_PRIVATE_PARAM]'
        : sanitizeStoredParam(child),
    ]),
  )
}

function parseUpdateParam(input: unknown): Effect.Effect<UpdateParamInput, AppError> {
  const parsed = UpdateParamInputSchema.safeParse(input)
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' }))
}

/**
 * params 切片对 AI 助手的贡献：页面可达性 + 系统参数读工具 + 白名单参数写工具，并声明 AI 会话留存天数来源。
 * 审批参数按不可变主键绑定，避免等待期间删除后重建同名参数导致串单。
 */
export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/params',
        title: '系统参数',
        permission: 'param:read',
        form: paramForm,
        search: ['keyword'],
      },
    ],
    readTools: [
      defineReadTool({
        name: 'queryParams',
        description: '查询系统参数列表，传键名时精确查询详情',
        shape: {
          ...aiPaginationShape,
          key: z.string().max(128).optional().describe('参数键名'),
          keyword: aiKeywordSchema,
        },
        required: 'param:read',
        sanitizeResult: sanitizeStoredParam,
        modelFields: [
          'id',
          'key',
          'name',
          'value',
          'valueType',
          'category',
          'description',
          'isReadonly',
          'status',
        ],
        execute: ({ key, ...input }) =>
          key
            ? getParamByKey(key).pipe(Effect.map(sanitizeParamSnapshot))
            : listParams(ListParamsInputSchema.parse(input)).pipe(
                Effect.map((page) => ({ ...page, items: page.items.map(sanitizeParamSnapshot) })),
              ),
      }),
    ],
    writeTools: [
      defineWriteTool({
        name: 'updateSystemParam',
        description: ACTION_LABEL,
        permission: 'param:write',
        readPermission: 'param:read',
        schema: aiSystemParamPatchSchema,
        proposalSpec,
        normalizeArgs: (args, proposal) =>
          proposal.kind === 'update'
            ? {
                ...Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'key')),
                id: proposal.target.resourceId,
                expectedUpdatedAt: proposal.precondition.expectedUpdatedAt,
              }
            : args,
        buildProposal: (input, rawArgs, options) =>
          Effect.gen(function* () {
            // 提案冻结漂移基线读取实时行（命中读缓存会让前值落后，导致审批虚假冲突）。
            const param = yield* getParam(input, options.lock, true).pipe(
              Effect.catch((error) =>
                Effect.fail(
                  options.lock && error.code === 'NOT_FOUND' ? aiTargetChangedError() : error,
                ),
              ),
            )
            if (!isMutableAiParam(param)) {
              return yield* options.lock
                ? aiTargetChangedError()
                : appError('IMMUTABLE_RESOURCE', {
                    resource: '系统参数',
                    operation: '通过 AI 修改',
                  })
            }
            return updatePreview(
              ACTION_LABEL,
              {
                resourceType: 'param',
                resourceId: param.id,
                names: { name: param.name, key: param.key },
                expectedUpdatedAt: param.updatedAt,
                expectedValues: { value: param.value, description: param.description },
              },
              rawArgs,
              options.redactFields,
              proposalSpec,
            )
          }),
        execute: (input) => parseUpdateParam(input).pipe(Effect.flatMap(updateParam)),
      }),
    ],
    resolveRetentionDays: Effect.fnUntraced(function* () {
      // 删除前直接读取当前配置，避免缓存未失效时沿用较短的保留期。
      const param = yield* findParamRepo({ key: AI_CONVERSATION_RETENTION_DAYS_KEY })
      return param === null
        ? DEFAULT_AI_RETENTION_DAYS
        : parseConfiguredRetentionDays(param.value, param.valueType)
    }),
  }
}
