import { z } from 'zod'

import {
  CodeKeySchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  hasProvidedField,
  nullableField,
  patchField,
} from '#core/primitives'
import { RecordStatusSchema } from '#enums'

const departmentFields = {
  parentId: UuidSchema.meta({ description: '父部门 ID（顶级部门为 NULL）' }),
  code: CodeKeySchema.meta({ description: '部门唯一编码' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '部门名称' }),
  ancestors: NonEmptyStringSchema.max(1000).meta({ description: '祖先路径物化字符串' }),
  sortOrder: z.int().min(0).max(10_000).meta({ description: '同级排序号（升序，0~10000）' }),
  status: RecordStatusSchema.meta({ description: '启停状态' }),
} as const

const leaderUserIds = z
  .array(UuidSchema)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, '部门负责人不能重复')
  .meta({ description: '负责人用户 ID 列表，传入空数组清空负责人' })

export const DepartmentSchema = z.object({
  ...entityBaseFields,
  ...departmentFields,
  parentId: nullableField(departmentFields.parentId),
  leaders: z
    .array(z.object({ id: UuidSchema, name: z.string().max(100) }))
    .meta({ description: '部门负责人列表，无部门读取权限时返回空数组' }),
})
export type Department = z.infer<typeof DepartmentSchema>

const DepartmentCursorSchema = DepartmentSchema.pick({ ancestors: true, sortOrder: true, id: true })

export const ListDepartmentsInputSchema = z
  .object({
    keyword: z
      .string()
      .trim()
      .max(100)
      .optional()
      .meta({ description: '按部门名称或编码模糊搜索' }),
    status: RecordStatusSchema.optional().meta({ description: '按启停状态筛选' }),
    limit: z
      .int()
      .min(1)
      .max(100)
      .optional()
      .meta({ description: '最多返回条数（供下拉选项等场景使用，不传返回全部）' }),
    cursor: DepartmentCursorSchema.optional().meta({
      description: '上页返回的续查位置，配合 limit 使用',
    }),
  })
  .refine((input) => input.cursor === undefined || input.limit !== undefined, {
    message: '使用游标时必须指定每页条数',
    path: ['limit'],
  })
export type ListDepartmentsInput = z.infer<typeof ListDepartmentsInputSchema>

export const ListDepartmentsOutputSchema = z.object({
  items: z.array(DepartmentSchema).meta({ description: '部门列表' }),
  nextCursor: DepartmentCursorSchema.optional().meta({
    description: '还有更多匹配部门时返回下一页游标',
  }),
})
export type ListDepartmentsOutput = z.infer<typeof ListDepartmentsOutputSchema>

export const ListDepartmentLevelInputSchema = z.object({
  parentId: UuidSchema.optional().meta({ description: '父部门 ID，省略时查询顶级部门' }),
  limit: z.int().min(1).max(50).optional().meta({ description: '最多返回的直属部门数' }),
})
export type ListDepartmentLevelInput = z.infer<typeof ListDepartmentLevelInputSchema>

const DepartmentTreeItemSchema = DepartmentSchema.extend({
  hasChildren: z.boolean().meta({ description: '是否存在未删除的直属子部门' }),
})
export type DepartmentTreeItem = z.infer<typeof DepartmentTreeItemSchema>

export const ListDepartmentLevelOutputSchema = z.object({
  items: z.array(DepartmentTreeItemSchema).meta({ description: '同一父部门下的直属部门' }),
})
export type ListDepartmentLevelOutput = z.infer<typeof ListDepartmentLevelOutputSchema>

export const DepartmentIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '部门 ID' }),
})

export const CreateDepartmentInputSchema = z.object({
  parentId: nullableField(departmentFields.parentId).optional(),
  code: departmentFields.code,
  name: departmentFields.name,
  sortOrder: departmentFields.sortOrder.default(0),
  status: departmentFields.status.default('active'),
  leaderUserIds: leaderUserIds.optional(),
})
export type CreateDepartmentInput = z.infer<typeof CreateDepartmentInputSchema>

/**
 * 部门 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const DEPARTMENT_PATCH_FIELDS = ['name', 'sortOrder', 'status', 'leaderUserIds'] as const

export const UpdateDepartmentInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '部门 ID' }),
    name: patchField(departmentFields.name),
    sortOrder: patchField(departmentFields.sortOrder),
    status: patchField(departmentFields.status),
    leaderUserIds: patchField(leaderUserIds),
  })
  .refine((data) => hasProvidedField(data, DEPARTMENT_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
export type UpdateDepartmentInput = z.infer<typeof UpdateDepartmentInputSchema>
