import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  CodeKeySchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  hasProvidedField,
  nullableField,
  nullablePatchField,
  patchField,
} from '#core/primitives'
import { DataScopeTypeSchema, RecordStatusSchema } from '#enums'

/** 仅保护系统枚举对应的类型与值，同一字典下的业务扩展项仍可自由维护。 */
export function isPresetDict(code: string, value?: string): boolean {
  if (code === 'record_status') {
    return value === undefined || RecordStatusSchema.validate(value)
  }
  return code === 'data_scope' && (value === undefined || DataScopeTypeSchema.validate(value))
}

const dictTypeFields = {
  code: CodeKeySchema.meta({ description: '字典唯一编码' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '字典名称' }),
  description: z.string().trim().max(500).meta({ description: '字典用途说明' }),
  isPublic: z.boolean().meta({ description: '是否允许匿名公开读取' }),
  status: RecordStatusSchema.meta({ description: '启停状态' }),
  sortOrder: z.int().min(0).max(10_000).meta({ description: '展示排序号（0~10000）' }),
} as const

const dictItemFields = {
  dictTypeId: UuidSchema.meta({ description: '所属字典类型 ID' }),
  value: CodeKeySchema.meta({ description: '字典项存储值' }),
  label: NonEmptyStringSchema.max(100).meta({ description: '字典项展示文案' }),
  description: z.string().trim().max(500).meta({ description: '字典项备注' }),
  status: RecordStatusSchema.meta({ description: '启停状态' }),
  sortOrder: z.int().min(0).max(10_000).meta({ description: '展示排序号（0~10000）' }),
  isDefault: z.boolean().meta({ description: '是否为默认选中项' }),
  extra: z.record(z.string(), z.unknown()).meta({ description: '扩展 JSON 元数据' }),
} as const

export const DictTypeSchema = z.object({
  ...entityBaseFields,
  ...dictTypeFields,
  description: nullableField(dictTypeFields.description),
})
export type DictType = z.infer<typeof DictTypeSchema>

export const DictItemSchema = z.object({
  ...entityBaseFields,
  dictTypeId: dictItemFields.dictTypeId,
  dictCode: CodeKeySchema.meta({ description: '所属字典编码' }),
  value: dictItemFields.value,
  label: dictItemFields.label,
  description: nullableField(dictItemFields.description),
  status: dictItemFields.status,
  sortOrder: dictItemFields.sortOrder,
  isDefault: dictItemFields.isDefault,
  extra: nullableField(dictItemFields.extra),
})
export type DictItem = z.infer<typeof DictItemSchema>

export const PublicDictItemSchema = DictItemSchema.pick({
  value: true,
  label: true,
  sortOrder: true,
  isDefault: true,
  extra: true,
})
export type PublicDictItem = z.infer<typeof PublicDictItemSchema>

export const DictWithItemsSchema = z.object({
  code: dictTypeFields.code,
  name: dictTypeFields.name,
  items: z.array(PublicDictItemSchema).meta({ description: '启用中的字典项列表' }),
})
export type DictWithItems = z.infer<typeof DictWithItemsSchema>

export const DICT_SORT_BY = ['createdAt', 'updatedAt', 'code', 'name', 'sortOrder'] as const
export const DICT_ITEM_SORT_BY = ['sortOrder', 'value', 'label', 'createdAt'] as const

export const ListDictTypesInputSchema = createOffsetQuerySchema(DICT_SORT_BY, {
  sortBy: 'sortOrder',
  sortOrder: 'asc',
}).extend({
  status: RecordStatusSchema.optional().meta({ description: '按启停状态筛选' }),
})
export type ListDictTypesInput = z.infer<typeof ListDictTypesInputSchema>

export const ListDictTypesOutputSchema = createOffsetPageSchema(DictTypeSchema)
export type ListDictTypesOutput = z.infer<typeof ListDictTypesOutputSchema>

export const DictTypeIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '字典类型 ID' }),
})

export const DictCodeInputSchema = z.object({
  code: dictTypeFields.code,
})

export const CreateDictTypeInputSchema = z.object({
  code: dictTypeFields.code,
  name: dictTypeFields.name,
  description: nullableField(dictTypeFields.description).optional(),
  isPublic: dictTypeFields.isPublic.default(false),
  status: dictTypeFields.status.default('active'),
  sortOrder: dictTypeFields.sortOrder.default(0),
})
export type CreateDictTypeInput = z.infer<typeof CreateDictTypeInputSchema>

/**
 * 字典类型 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const DICT_TYPE_PATCH_FIELDS = [
  'name',
  'description',
  'isPublic',
  'status',
  'sortOrder',
] as const

export const UpdateDictTypeInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '字典类型 ID' }),
    name: patchField(dictTypeFields.name),
    description: nullablePatchField(dictTypeFields.description),
    isPublic: patchField(dictTypeFields.isPublic),
    status: patchField(dictTypeFields.status),
    sortOrder: patchField(dictTypeFields.sortOrder),
  })
  .refine((data) => hasProvidedField(data, DICT_TYPE_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
export type UpdateDictTypeInput = z.infer<typeof UpdateDictTypeInputSchema>

export const ListDictItemsInputSchema = createOffsetQuerySchema(DICT_ITEM_SORT_BY, {
  sortBy: 'sortOrder',
  sortOrder: 'asc',
}).extend({
  dictTypeId: dictItemFields.dictTypeId,
  status: RecordStatusSchema.optional().meta({ description: '按启停状态筛选' }),
})
export type ListDictItemsInput = z.infer<typeof ListDictItemsInputSchema>

export const ListDictItemsOutputSchema = createOffsetPageSchema(DictItemSchema)
export type ListDictItemsOutput = z.infer<typeof ListDictItemsOutputSchema>

export const CreateDictItemInputSchema = z.object({
  dictTypeId: dictItemFields.dictTypeId,
  value: dictItemFields.value,
  label: dictItemFields.label,
  description: nullableField(dictItemFields.description).optional(),
  status: dictItemFields.status.default('active'),
  sortOrder: dictItemFields.sortOrder.default(0),
  isDefault: dictItemFields.isDefault.default(false),
  extra: nullableField(dictItemFields.extra).optional(),
})
export type CreateDictItemInput = z.infer<typeof CreateDictItemInputSchema>

/**
 * 字典项 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const DICT_ITEM_PATCH_FIELDS = [
  'value',
  'label',
  'description',
  'status',
  'sortOrder',
  'isDefault',
  'extra',
] as const

export const UpdateDictItemInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '字典项 ID' }),
    value: patchField(dictItemFields.value),
    label: patchField(dictItemFields.label),
    description: nullablePatchField(dictItemFields.description),
    status: patchField(dictItemFields.status),
    sortOrder: patchField(dictItemFields.sortOrder),
    isDefault: patchField(dictItemFields.isDefault),
    extra: nullablePatchField(dictItemFields.extra),
  })
  .refine((data) => hasProvidedField(data, DICT_ITEM_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
export type UpdateDictItemInput = z.infer<typeof UpdateDictItemInputSchema>

const moveItemFields = {
  dictTypeId: dictItemFields.dictTypeId,
  id: UuidSchema.meta({ description: '要移动的字典项 ID' }),
}

export const MoveDictItemInputSchema = z.union([
  z
    .strictObject({
      ...moveItemFields,
      targetId: UuidSchema.meta({ description: '参照字典项 ID' }),
      placement: z.enum(['before', 'after']).meta({ description: '移到参照项之前或之后' }),
    })
    .refine(({ id, targetId }) => id !== targetId, {
      path: ['targetId'],
      message: '参照项不能是要移动的字典项',
    }),
  z.strictObject({
    ...moveItemFields,
    position: z.int32().positive().meta({ description: '移动后在整个字典中的位置，从 1 开始' }),
  }),
])
export type MoveDictItemInput = z.infer<typeof MoveDictItemInputSchema>

export const MoveDictItemOutputSchema = z.object({ moved: z.literal(true) })
