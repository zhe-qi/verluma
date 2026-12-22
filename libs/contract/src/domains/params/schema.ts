import { z } from 'zod'

import {
  createCursorPageSchema,
  createCursorQuerySchema,
  createOffsetPageSchema,
  createOffsetQuerySchema,
} from '#core/pagination'
import {
  CodeKeySchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  hasProvidedField,
  nullableField,
  nullablePatchField,
  patchField,
} from '#core/primitives'
import { ParamValueTypeSchema } from '#enums'

const paramFields = {
  key: CodeKeySchema.meta({ description: '参数唯一键' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '参数中文名称' }),
  value: z.string().max(10_000).meta({ description: '参数序列化字符串值（最多 10000 字符）' }),
  valueType: ParamValueTypeSchema.meta({ description: '参数声明类型' }),
  description: z.string().trim().max(500).meta({ description: '参数说明' }),
  isPublic: z.boolean().meta({ description: '是否对前台公开暴露' }),
  isReadonly: z.boolean().meta({ description: '是否为系统只读参数' }),
} as const

export const ParamSchema = z.object({
  ...entityBaseFields,
  ...paramFields,
  description: nullableField(paramFields.description),
})
export type Param = z.infer<typeof ParamSchema>

export const PublicParamSchema = ParamSchema.pick({
  key: true,
  value: true,
  valueType: true,
})
export type PublicParam = z.infer<typeof PublicParamSchema>

export const SITE_NAME_PARAM_KEY = 'sys.site_name'
/** 仅允许助手预填或提议修改已评估过的参数，登录策略与留存配置不开放。 */
export const AI_MUTABLE_PARAM_KEYS: ReadonlySet<string> = new Set([
  SITE_NAME_PARAM_KEY,
  'sys.upload_max_mb',
])
export const SiteNameSchema = NonEmptyStringSchema.meta({ description: '平台名称' })

export const PublicStartupParamsSchema = z.object({
  siteName: SiteNameSchema.nullable(),
})

export const PARAM_SORT_BY = ['createdAt', 'updatedAt', 'key', 'name'] as const
export const PARAM_CURSOR_SORT_BY = ['createdAt', 'key'] as const

export const ListParamsInputSchema = createOffsetQuerySchema(PARAM_SORT_BY, {
  sortBy: 'key',
  sortOrder: 'asc',
}).extend({
  valueType: ParamValueTypeSchema.optional().meta({ description: '按参数类型筛选' }),
  isPublic: z.boolean().optional().meta({ description: '按是否公开筛选' }),
})
export type ListParamsInput = z.infer<typeof ListParamsInputSchema>

export const ListParamsOutputSchema = createOffsetPageSchema(ParamSchema)
export type ListParamsOutput = z.infer<typeof ListParamsOutputSchema>

export const ListParamsCursorInputSchema = createCursorQuerySchema(PARAM_CURSOR_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  valueType: ParamValueTypeSchema.optional().meta({ description: '按参数类型筛选' }),
})
export type ListParamsCursorInput = z.infer<typeof ListParamsCursorInputSchema>

export const ListParamsCursorOutputSchema = createCursorPageSchema(ParamSchema)
export type ListParamsCursorOutput = z.infer<typeof ListParamsCursorOutputSchema>

export const ParamKeyInputSchema = z.object({
  key: paramFields.key,
})

export const ParamIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '参数 ID' }),
})

export const CreateParamInputSchema = z.object({
  key: paramFields.key,
  name: paramFields.name,
  value: paramFields.value,
  valueType: paramFields.valueType.default('string'),
  description: nullableField(paramFields.description).optional(),
  isPublic: paramFields.isPublic.default(false),
  isReadonly: paramFields.isReadonly.default(false),
})
export type CreateParamInput = z.infer<typeof CreateParamInputSchema>

/**
 * 系统参数 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const PARAM_PATCH_FIELDS = ['name', 'value', 'valueType', 'description', 'isPublic'] as const

export const UpdateParamInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '参数 ID' }),
    expectedUpdatedAt: IsoDateTimeSchema.optional().meta({
      description: '编辑时读取的更新时间，提供时拒绝覆盖新修订',
    }),
    name: patchField(paramFields.name),
    value: patchField(paramFields.value),
    valueType: patchField(paramFields.valueType),
    description: nullablePatchField(paramFields.description),
    isPublic: patchField(paramFields.isPublic),
  })
  .refine((data) => hasProvidedField(data, PARAM_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
export type UpdateParamInput = z.infer<typeof UpdateParamInputSchema>

export const PublicParamsInputSchema = z
  .object({
    limit: z
      .int()
      .min(1)
      .max(100)
      .optional()
      .meta({ description: '每页条数，省略时返回全部公开参数' }),
    cursor: paramFields.key.optional().meta({ description: '上页返回的参数键，配合 limit 续查' }),
  })
  .refine((input) => input.cursor === undefined || input.limit !== undefined, {
    message: '使用游标时必须指定每页条数',
    path: ['limit'],
  })
export type PublicParamsInput = z.infer<typeof PublicParamsInputSchema>

export const PublicParamsOutputSchema = z.object({
  items: z.array(PublicParamSchema).meta({ description: '公开参数列表' }),
  nextCursor: paramFields.key.optional().meta({ description: '还有更多公开参数时返回下一页游标' }),
})
export type PublicParamsOutput = z.infer<typeof PublicParamsOutputSchema>
