import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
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
import { DataScopeTypeSchema, RecordStatusSchema } from '#enums'
import { PermissionSchema } from '#permissions'

import { AdminUserSchema } from '../users/schema.ts'

export const RoleScopeOverrideSchema = z
  .object({
    permission: PermissionSchema,
    dataScope: DataScopeTypeSchema,
    customDepartmentIds: z.array(UuidSchema).max(200).meta({
      description: '仅自定义范围可指定部门，其他范围须传空数组',
    }),
  })
  .refine(
    ({ dataScope, customDepartmentIds }) =>
      dataScope === 'CUSTOM' ? customDepartmentIds.length > 0 : customDepartmentIds.length === 0,
    { message: '仅自定义范围需要选择部门，且至少选择一个', path: ['customDepartmentIds'] },
  )
  .refine(
    ({ customDepartmentIds }) => new Set(customDepartmentIds).size === customDepartmentIds.length,
    {
      message: '自定义部门不能重复',
      path: ['customDepartmentIds'],
    },
  )
export type RoleScopeOverride = z.infer<typeof RoleScopeOverrideSchema>

const roleFields = {
  code: CodeKeySchema.meta({ description: '角色唯一编码' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '角色名称' }),
  description: z.string().trim().max(500).meta({ description: '角色说明' }),
  dataScope: DataScopeTypeSchema.meta({
    description:
      '角色配置的行级数据权限范围，未安装部门模块时仅可设置 SELF_ONLY 或 ALL，已有部门范围按仅本人执行',
  }),
  permissions: z
    .array(PermissionSchema)
    .max(100)
    .meta({ description: '授权的 Cedar 权限动作键数组' }),
  scopeOverrides: z
    .array(RoleScopeOverrideSchema)
    .max(100)
    .refine((items) => new Set(items.map((item) => item.permission)).size === items.length, {
      message: '同一权限点只能设置一次数据范围',
    })
    .meta({ description: '逐权限点覆盖角色默认范围，未覆盖的权限点继承默认范围' }),
  isSystem: z.boolean().meta({
    description:
      '是否为系统内置角色（禁止删除，且锁定权限/数据范围/启停状态，仅允许修改名称与说明）',
  }),
  status: RecordStatusSchema.meta({ description: '启停状态' }),
  customDepartmentIds: z.array(UuidSchema).max(200).meta({
    description: '自定义数据范围关联部门 ID 列表（仅 dataScope=CUSTOM 时生效）',
  }),
} as const

export const RoleSchema = z.object({
  ...entityBaseFields,
  ...roleFields,
  description: nullableField(roleFields.description),
})
export type Role = z.infer<typeof RoleSchema>

export const ROLE_SORT_BY = ['createdAt', 'updatedAt', 'code', 'name'] as const

export const ListRolesInputSchema = createOffsetQuerySchema(ROLE_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'asc',
}).extend({
  status: RecordStatusSchema.optional().meta({ description: '按启停状态筛选' }),
})
export type ListRolesInput = z.infer<typeof ListRolesInputSchema>

export const ListRolesOutputSchema = createOffsetPageSchema(RoleSchema)
export type ListRolesOutput = z.infer<typeof ListRolesOutputSchema>

export const RoleIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '角色 ID' }),
})

/**
 * 未附加跨字段 refine 的创建角色对象 Schema：
 * Zod v4 禁止在含 refinement 的 Schema 上调用 `.pick()` / `.omit()` / `.partial()`，
 * 前端表单等消费方需要按字段裁剪时一律从本基础 Schema 派生。
 */
export const CreateRoleBaseSchema = z.object({
  code: roleFields.code,
  name: roleFields.name,
  description: nullableField(roleFields.description).optional(),
  dataScope: roleFields.dataScope.default('SELF_ONLY'),
  permissions: roleFields.permissions.default([]),
  scopeOverrides: roleFields.scopeOverrides.optional(),
  customDepartmentIds: roleFields.customDepartmentIds.default([]),
  status: roleFields.status.default('active'),
})

function overridesGranted({
  permissions,
  scopeOverrides,
}: Pick<z.input<typeof CreateRoleBaseSchema>, 'permissions' | 'scopeOverrides'>) {
  return (
    !permissions ||
    !scopeOverrides ||
    scopeOverrides.every(({ permission }) => permissions.includes(permission))
  )
}

const overrideGrantError = { message: '只能为已授予的权限点设置范围', path: ['scopeOverrides'] }

export const CreateRoleInputSchema = CreateRoleBaseSchema.refine(
  (data) => data.dataScope !== 'CUSTOM' || data.customDepartmentIds.length > 0,
  {
    message: '自定义数据权限至少需要选择一个部门',
    path: ['customDepartmentIds'],
  },
).refine(overridesGranted, overrideGrantError)
export type CreateRoleInput = z.infer<typeof CreateRoleInputSchema>

/**
 * 角色 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 * 标量字段与 `customDepartmentIds` 分行声明，便于按需复用只改标量的局部更新路径。
 */
export const ROLE_SCALAR_PATCH_FIELDS = [
  'name',
  'description',
  'dataScope',
  'permissions',
  'scopeOverrides',
  'status',
] as const

export const ROLE_SYSTEM_LOCKED_FIELDS = [
  'dataScope',
  'permissions',
  'scopeOverrides',
  'customDepartmentIds',
  'status',
] as const

export const ROLE_PATCH_FIELDS = [...ROLE_SCALAR_PATCH_FIELDS, 'customDepartmentIds'] as const

export const UpdateRoleInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '角色 ID' }),
    name: patchField(roleFields.name),
    description: nullablePatchField(roleFields.description),
    dataScope: patchField(roleFields.dataScope),
    permissions: patchField(roleFields.permissions),
    scopeOverrides: patchField(roleFields.scopeOverrides),
    customDepartmentIds: patchField(roleFields.customDepartmentIds),
    status: patchField(roleFields.status),
  })
  .refine(overridesGranted, overrideGrantError)
  .refine((data) => hasProvidedField(data, ROLE_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
  .refine(
    (data) =>
      !(
        data.dataScope === 'CUSTOM' &&
        data.customDepartmentIds !== undefined &&
        data.customDepartmentIds.length === 0
      ),
    { message: '自定义数据权限至少需要选择一个部门', path: ['customDepartmentIds'] },
  )
export type UpdateRoleInput = z.infer<typeof UpdateRoleInputSchema>

/** 角色成员摘要行（用于角色详情抽屉中的成员管理列表） */
export const RoleMemberSchema = AdminUserSchema.pick({
  id: true,
  name: true,
  username: true,
  email: true,
  departmentId: true,
  departmentName: true,
  status: true,
}).extend({
  assignedAt: IsoDateTimeSchema.meta({ description: '可见授权中最早的分配时间（UTC）' }),
  hasManualGlobalGrant: z
    .boolean()
    .meta({ description: '存在可由角色成员管理移除的账号级手动授权' }),
})
export type RoleMember = z.infer<typeof RoleMemberSchema>

export const ROLE_MEMBER_SORT_BY = ['assignedAt', 'name', 'username'] as const

export const ListRoleMembersInputSchema = createOffsetQuerySchema(ROLE_MEMBER_SORT_BY, {
  sortBy: 'assignedAt',
  sortOrder: 'asc',
}).extend({
  id: UuidSchema.meta({ description: '角色 ID' }),
})
export type ListRoleMembersInput = z.infer<typeof ListRoleMembersInputSchema>

export const ListRoleMembersOutputSchema = createOffsetPageSchema(RoleMemberSchema)
export type ListRoleMembersOutput = z.infer<typeof ListRoleMembersOutputSchema>

export const RoleMemberIdsInputSchema = z.object({
  id: UuidSchema.meta({ description: '角色 ID' }),
  userIds: z
    .array(UuidSchema)
    .min(1)
    .max(100)
    .meta({ description: '目标用户 ID 列表（1~100 个）' }),
})
export type RoleMemberIdsInput = z.infer<typeof RoleMemberIdsInputSchema>

export const AssignRoleMembersOutputSchema = z.object({
  assignedCount: z.int().min(0).meta({ description: '实际新增分配条数' }),
})
export type AssignRoleMembersOutput = z.infer<typeof AssignRoleMembersOutputSchema>

export const RemoveRoleMembersOutputSchema = z.object({
  removedCount: z.int().min(0).meta({ description: '实际移除条数' }),
})
export type RemoveRoleMembersOutput = z.infer<typeof RemoveRoleMembersOutputSchema>
