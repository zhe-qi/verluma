import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  CodeKeySchema,
  EmailSchema,
  NonEmptyStringSchema,
  PasswordSchema,
  UsernameSchema,
  UuidSchema,
  entityBaseFields,
  hasProvidedField,
  nullableField,
  nullablePatchField,
  patchField,
} from '#core/primitives'
import { RecordStatusSchema } from '#enums'

const userFields = {
  name: NonEmptyStringSchema.max(100).meta({ description: '用户显示名称' }),
  email: EmailSchema.nullable().meta({ description: '联系邮箱（选填）' }),
  username: UsernameSchema.meta({ description: '登录用户名（全局唯一，必填）' }),
  departmentId: UuidSchema.meta({ description: '所属部门 ID，未安装部门模块时无归属' }),
  status: RecordStatusSchema.meta({ description: '账号启停状态' }),
} as const

export const AdminUserSchema = z.object({
  ...entityBaseFields,
  name: userFields.name,
  email: userFields.email,
  username: userFields.username,
  departmentId: nullableField(userFields.departmentId),
  departmentCode: CodeKeySchema.nullable().meta({ description: '所属部门编码' }),
  departmentName: z.string().max(100).nullable().meta({ description: '所属部门名称' }),
  status: userFields.status,
  isSuperAdmin: z.boolean().meta({ description: '是否为超级管理员' }),
  mustChangePassword: z.boolean().meta({ description: '是否要求下次登录强制修改密码' }),
  twoFactorEnabled: z.boolean().meta({ description: '是否已开启两步验证（2FA）' }),
  roleIds: z.array(UuidSchema).meta({ description: '已分配角色 ID 列表' }),
  roleCodes: z.array(CodeKeySchema).meta({ description: '已分配角色编码列表' }),
})
export type AdminUser = z.infer<typeof AdminUserSchema>

export const USER_SORT_BY = ['createdAt', 'updatedAt', 'name', 'email'] as const

export const ListUsersInputSchema = createOffsetQuerySchema(USER_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  departmentId: UuidSchema.optional().meta({ description: '按所属部门 ID 筛选' }),
  excludeDepartmentId: UuidSchema.optional().meta({
    description: '只查询有归属部门且不属于指定部门的账号',
  }),
  roleId: UuidSchema.optional().meta({ description: '按已分配角色 ID 筛选' }),
  status: RecordStatusSchema.optional().meta({ description: '按账号启停状态筛选' }),
})
export type ListUsersInput = z.infer<typeof ListUsersInputSchema>

export const ListUsersOutputSchema = createOffsetPageSchema(AdminUserSchema)
export type ListUsersOutput = z.infer<typeof ListUsersOutputSchema>

export const UserIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '用户 ID' }),
})

export const MAX_ROLES_PER_USER = 100
const userRoleIds = z.array(UuidSchema).max(MAX_ROLES_PER_USER)

export const CreateUserInputSchema = z.object({
  name: userFields.name,
  email: userFields.email.optional(),
  username: UsernameSchema.meta({ description: '登录用户名（创建时必填，全局唯一）' }),
  password: PasswordSchema.meta({ description: '初始登录密码（8~128 位）' }),
  mustChangePassword: z.boolean().default(true).meta({ description: '首次登录是否强制修改密码' }),
  departmentId: nullableField(userFields.departmentId).optional(),
  status: userFields.status.default('active'),
  roleIds: userRoleIds.default([]).meta({ description: '初始分配的角色 ID 列表（最多 100 个）' }),
})
export type CreateUserInput = z.infer<typeof CreateUserInputSchema>

/**
 * 用户 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const USER_PATCH_FIELDS = ['name', 'email', 'username', 'departmentId', 'status'] as const

export const UpdateUserInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '用户 ID' }),
    name: patchField(userFields.name),
    email: patchField(userFields.email),
    username: patchField(
      UsernameSchema.meta({ description: '登录用户名（更新时非空，全局唯一）' }),
    ),
    departmentId: nullablePatchField(userFields.departmentId),
    status: patchField(userFields.status),
  })
  .refine((data) => hasProvidedField(data, USER_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
export type UpdateUserInput = z.infer<typeof UpdateUserInputSchema>

export const AssignUserRolesInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '用户 ID' }),
    addRoleIds: userRoleIds.meta({ description: '新增角色 ID 列表' }),
    removeRoleIds: userRoleIds.meta({ description: '移除角色 ID 列表' }),
  })
  .refine(
    ({ addRoleIds, removeRoleIds }) => addRoleIds.length + removeRoleIds.length > 0,
    '请至少变更一个角色',
  )
  .refine(
    ({ addRoleIds, removeRoleIds }) => !addRoleIds.some((id) => removeRoleIds.includes(id)),
    '同一角色不能同时新增和移除',
  )
export type AssignUserRolesInput = z.infer<typeof AssignUserRolesInputSchema>

export const ResetUserPasswordInputSchema = z.object({
  id: UuidSchema.meta({ description: '用户 ID' }),
  newPassword: PasswordSchema.meta({ description: '重置后的初始密码（8~128 位）' }),
  mustChangePassword: z
    .boolean()
    .default(true)
    .meta({ description: '重置后是否要求用户首次登录强制修改密码' }),
})
export type ResetUserPasswordInput = z.infer<typeof ResetUserPasswordInputSchema>

export const ResetUserPasswordOutputSchema = z.object({
  id: UuidSchema.meta({ description: '用户 ID' }),
  reset: z.literal(true).meta({ description: '密码重置完成标记' }),
})
export type ResetUserPasswordOutput = z.infer<typeof ResetUserPasswordOutputSchema>

export const BatchUserStatusInputSchema = z.object({
  ids: z.array(UuidSchema).min(1).max(100).meta({ description: '目标用户 ID 列表（1~100 个）' }),
  status: RecordStatusSchema.meta({ description: '目标启停状态' }),
})
export type BatchUserStatusInput = z.infer<typeof BatchUserStatusInputSchema>

export const BatchUserStatusOutputSchema = z.object({
  updatedCount: z.int().min(0).meta({ description: '实际更新条数' }),
})
export type BatchUserStatusOutput = z.infer<typeof BatchUserStatusOutputSchema>

export const BatchRemoveUsersInputSchema = z.object({
  ids: z.array(UuidSchema).min(1).max(100).meta({ description: '目标用户 ID 列表（1~100 个）' }),
})
export type BatchRemoveUsersInput = z.infer<typeof BatchRemoveUsersInputSchema>

export const BatchRemoveUsersOutputSchema = z.object({
  deletedCount: z.int().min(0).meta({ description: '实际删除条数' }),
})
export type BatchRemoveUsersOutput = z.infer<typeof BatchRemoveUsersOutputSchema>

export const UserSessionIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '用户 ID' }),
  sessionId: UuidSchema.meta({ description: '在线会话 ID' }),
})
export type UserSessionIdInput = z.infer<typeof UserSessionIdInputSchema>

export const RevokeUserSessionOutputSchema = z.object({
  id: UuidSchema.meta({ description: '已强制下线的会话 ID' }),
  revoked: z.literal(true).meta({ description: '下线确认标记' }),
})
export type RevokeUserSessionOutput = z.infer<typeof RevokeUserSessionOutputSchema>

export const RevokeAllUserSessionsOutputSchema = z.object({
  userId: UuidSchema.meta({ description: '目标用户 ID' }),
  revokedCount: z.int().min(0).meta({ description: '已强制下线的会话数量' }),
})
export type RevokeAllUserSessionsOutput = z.infer<typeof RevokeAllUserSessionsOutputSchema>
