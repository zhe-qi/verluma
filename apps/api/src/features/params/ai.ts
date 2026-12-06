import { Effect } from 'effect'
import { z } from 'zod'

import { parseRetentionDays } from '#features/audit-logs/logic'
import {
  aiTargetChangedError,
  defineReadTool,
  defineWriteTool,
  type AiCapabilityContribution,
} from '#shared/ai-capabilities'
import { updatePreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError, type AppError } from '#shared/errors'
import {
  ListParamsInputSchema,
  ParamKeyInputSchema,
  UpdateParamInputSchema,
  UuidSchema,
  type UpdateParamInput,
} from '@verluma/contract'

import { getParam, getParamByKey, listParams, updateParam } from './service.ts'

const ACTION_LABEL = '更新白名单内系统参数的值或说明'
const RETENTION_DAYS_FALLBACK = 180
const AI_CONVERSATION_RETENTION_DAYS_KEY = 'sys.ai_conversation_retention_days'

// 仅纳入已评估的业务参数，登录策略和留存参数不进入白名单。
const AI_MUTABLE_PARAM_KEYS: ReadonlySet<string> = new Set(['sys.site_name', 'sys.upload_max_mb'])

/** 模型可见的分页参数：与人工页面解耦，收窄到 50 条以内以控制上下文预算。 */
const pagination = {
  page: z.int().min(1).default(1).describe('页码，默认 1'),
  pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
}
const keyword = z.string().trim().max(100).optional().describe('搜索关键词')

const aiParamPatchFields = {
  value: UpdateParamInputSchema.shape.value,
  description: UpdateParamInputSchema.shape.description,
}

/** 系统参数写工具入参：按参数 ID 或键名二选一定位，且必须提供待修改的值或说明。 */
const aiSystemParamPatchSchema = z
  .union([
    z.strictObject({ id: UuidSchema, ...aiParamPatchFields }),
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
    pages: [{ pathname: '/system/params', title: '系统参数', permission: 'param:read' }],
    readTools: [
      defineReadTool({
        name: 'queryParams',
        description: '查询系统参数列表，传键名时精确查询详情',
        shape: {
          ...pagination,
          key: z.string().max(128).optional().describe('参数键名'),
          keyword,
        },
        required: 'param:read',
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
          key ? getParamByKey(key) : listParams(ListParamsInputSchema.parse(input)),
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
              }
            : args,
        buildProposal: (input, rawArgs, options) =>
          Effect.gen(function* () {
            const param = yield* getParam(input, options.lock).pipe(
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
    resolveRetentionDays: () =>
      Effect.gen(function* () {
        const param = yield* getParamByKey(AI_CONVERSATION_RETENTION_DAYS_KEY).pipe(
          Effect.catch((error) =>
            error.code === 'NOT_FOUND' ? Effect.succeed(null) : Effect.fail(error),
          ),
        )
        return parseRetentionDays(param?.value, RETENTION_DAYS_FALLBACK)
      }),
  }
}
