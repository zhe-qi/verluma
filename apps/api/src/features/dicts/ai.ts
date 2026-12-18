import { Effect } from 'effect'
import { z } from 'zod'

import {
  aiKeywordSchema,
  aiOptionalRecordIdSchema,
  aiPaginationShape,
  aiRecordStatusSchema,
  aiTargetChangedError,
  defineReadTool,
  defineWriteTool,
  type AiCapabilityContribution,
} from '#shared/ai-capability-types'
import { createPreview, updatePreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError } from '#shared/errors'
import {
  CreateDictItemInputSchema,
  ListDictItemsInputSchema,
  ListDictTypesInputSchema,
  UpdateDictItemInputSchema,
  UuidSchema,
} from '@verluma/contract'

import { canCreateDictItemForAiProposal, getDictItemForAiProposal } from './ai.service.ts'
import { exactDictQuery } from './queries.ts'
import {
  createDictItem,
  getDictTypeById,
  listDictItems,
  listDictTypes,
  updateDictItem,
} from './service.ts'

const JsonSchema = z.json()
const dictTypeModelFields = ['id', 'code', 'name', 'status'] as const

const ACTION_LABEL = '按字典项 ID 更新，或按字典类型 ID 新增字典项'

/** 字典项提案的展示规则：字段中文标签同时充当创建卡的展示白名单。 */
const proposalSpec = {
  fieldLabels: {
    label: '标签',
    value: '值',
    sortOrder: '排序',
    status: '状态',
    isDefault: '默认项',
    extra: '扩展属性',
  },
  displayNameFields: ['label'],
  updateNameFields: ['label'],
  parentResourceFields: ['dictTypeId'],
  nestedJsonFields: ['extra'],
} satisfies ProposalFormatSpec

/**
 * 写工具入参：按字典类型新增（创建分支）或按字典项 ID 修改（更新分支）。
 * 两个分支互斥，更新分支沿用契约「至少提供一个有效 PATCH 字段」的校验。
 */
const upsertDictItemSchema = z.union([
  z.strictObject(CreateDictItemInputSchema.shape),
  z
    .strictObject(UpdateDictItemInputSchema.shape)
    .refine((input) => UpdateDictItemInputSchema.safeParse(input).success),
])

/**
 * dicts 切片对 AI 助手的贡献：页面可达性 + 字典查询读工具 + 新增/修改字典项写工具。
 * 读工具只暴露模型需要的展示字段；审批需冻结目标 ID、前值与更新时间，供批准时在同一事务内核对漂移。
 */
export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [
      {
        pathname: '/system/dicts',
        title: '字典管理',
        permission: 'dict:read',
        search: ['keyword'],
      },
    ],
    readTools: [
      defineReadTool({
        name: 'queryDictItems',
        description: '分页查询指定字典类型下的字典项',
        shape: {
          ...aiPaginationShape,
          dictTypeId: UuidSchema.describe('字典类型 ID'),
          keyword: aiKeywordSchema,
          status: aiRecordStatusSchema,
        },
        required: 'dict:read',
        modelFields: ['id', 'dictTypeId', 'label', 'value', 'sortOrder', 'status'],
        execute: (input) => listDictItems(ListDictItemsInputSchema.parse(input)),
      }),
      defineReadTool(exactDictQuery),
      defineReadTool({
        name: 'queryDictTypes',
        description: '分页搜索字典类型，传 ID 时查询详情。核对编码是否存在用 findDictTypeByCode',
        shape: {
          ...aiPaginationShape,
          id: aiOptionalRecordIdSchema,
          keyword: aiKeywordSchema,
          status: aiRecordStatusSchema,
        },
        required: 'dict:read',
        modelFields: dictTypeModelFields,
        execute: ({ id, ...input }) =>
          id ? getDictTypeById(id) : listDictTypes(ListDictTypesInputSchema.parse(input)),
      }),
    ],
    writeTools: [
      defineWriteTool({
        name: 'upsertDictItem',
        description: ACTION_LABEL,
        permission: 'dict:write',
        readPermission: 'dict:read',
        schema: upsertDictItemSchema,
        proposalSpec,
        buildProposal: (input, rawArgs, options) =>
          Effect.gen(function* () {
            if ('dictTypeId' in input) {
              const allowed = yield* canCreateDictItemForAiProposal(
                input.dictTypeId,
                input.value,
                options.lock,
              )
              if (!allowed) {
                return yield* options.lock
                  ? aiTargetChangedError()
                  : appError(
                      'CONFLICT',
                      { resource: 'AI 会话' },
                      { message: '字典类型不可用或字典项值已存在' },
                    )
              }
              return createPreview(
                ACTION_LABEL,
                'dict_item',
                input.dictTypeId,
                rawArgs,
                options.redactFields,
                proposalSpec,
              )
            }
            const row = yield* getDictItemForAiProposal(input.id, options.lock)
            if (!row) {
              return yield* options.lock
                ? aiTargetChangedError()
                : appError('NOT_FOUND', { resource: '字典项' })
            }
            const expectedValues = Object.fromEntries(
              Object.keys(rawArgs)
                .filter((key) => key !== 'id')
                .map((key) => [key, JsonSchema.parse(Reflect.get(row, key))]),
            )
            return updatePreview(
              ACTION_LABEL,
              {
                resourceType: 'dict_item',
                resourceId: row.id,
                names: { label: row.label },
                expectedUpdatedAt: row.updatedAt.toString(),
                expectedValues,
              },
              rawArgs,
              options.redactFields,
              proposalSpec,
            )
          }),
        execute: (input) => ('id' in input ? updateDictItem(input) : createDictItem(input)),
      }),
    ],
  }
}
