import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  CodeKeySchema,
  EmailSchema,
  IsoDateTimeSchema,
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
import { DataScopeTypeSchema, RecordStatusSchema } from '#enums'
import { PermissionSchema } from '#permissions'

const userFields = {
  name: NonEmptyStringSchema.max(100).meta({ description: '用户显示名称' }),
  email: EmailSchema.nullable().meta({ description: '联系邮箱（选填）' }),
  username: UsernameSchema.meta({ description: '登录用户名（全局唯一，必填）' }),
  departmentId: UuidSchema.meta({ description: '主部门 ID，未安装部门模块时无归属' }),
  status: RecordStatusSchema.meta({ description: '账号启停状态' }),
} as const

const grantFields = {
  departmentId: UuidSchema.nullable().meta({ description: '授权适用部门，空值表示账号级授权' }),
  source: z.string().meta({ description: '授权来源' }),
  sourceId: z.string().meta({ description: '来源记录 ID' }),
} as const

const departmentIds = z.array(UuidSchema).max(100)

export const AdminUserSchema = z.object({
  ...entityBaseFields,
  name: userFields.name,
  email: userFields.email,
  username: userFields.username,
  avatarUrl: z
    .string()
    .startsWith('/api/avatars/')
    .optional()
    .meta({ description: '当前头像的站内地址，未设置时省略' }),
  departmentId: nullableField(userFields.departmentId),
  departmentIds: z.array(UuidSchema).meta({ description: '可见的有效任职部门 ID' }),
  memberships: z
    .array(z.object({ id: UuidSchema, name: z.string(), code: CodeKeySchema }))
    .meta({ description: '可见任职，管理时保留已停用的部门' }),
  departmentCode: CodeKeySchema.nullable().meta({ description: '主部门编码' }),
  departmentName: z.string().max(100).nullable().meta({ description: '主部门名称' }),
  status: userFields.status,
  isSuperAdmin: z.boolean().meta({ description: '是否为超级管理员' }),
  mustChangePassword: z.boolean().meta({ description: '是否要求下次登录强制修改密码' }),
  twoFactorEnabled: z.boolean().meta({ description: '是否已开启两步验证（2FA）' }),
  roleIds: z.array(UuidSchema).meta({ description: '去重后的已分配角色 ID 列表' }),
  roleBindings: z
    .array(
      z.object({
        ...grantFields,
        roleId: UuidSchema,
        roleCode: CodeKeySchema,
        createdAt: IsoDateTimeSchema,
      }),
    )
    .meta({ description: '有权查看的角色授权明细，含适用部门和来源' }),
  roleBindingsHidden: z
    .literal(true)
    .optional()
    .meta({ description: '无权查看该用户的角色绑定时为真，角色数组随之隐藏' }),
  roleCodes: z.array(CodeKeySchema).meta({ description: '已分配角色编码列表' }),
})
export type AdminUser = z.infer<typeof AdminUserSchema>

/** 写入成功后，记录不在读取范围内时只确认 ID。 */
export const UserWriteResultSchema = z.union([
  AdminUserSchema,
  AdminUserSchema.pick({ id: true }).strict(),
])

export const USER_SORT_BY = ['createdAt', 'updatedAt', 'name', 'email'] as const

export const ListUsersInputSchema = createOffsetQuerySchema(USER_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  departmentId: UuidSchema.optional().meta({ description: '按任职部门 ID 筛选（含兼职）' }),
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

export const DiagnoseAccessInputSchema = UserIdInputSchema.extend({
  targetUserId: UuidSchema.meta({ description: '待操作的用户记录 ID' }),
  operation: z
    .enum(['read', 'update', 'disable'])
    .meta({ description: '查看、编辑基本资料或停用' }),
})
export type DiagnoseAccessInput = z.infer<typeof DiagnoseAccessInputSchema>

export const DiagnoseAccessOutputSchema = z.object({
  allowed: z.boolean().meta({ description: '当前是否允许该操作' }),
  reason: z
    .enum([
      'allowed',
      'disabled',
      'login_required',
      'missing_permission',
      'out_of_scope',
      'higher_authority',
      'business_rule',
    ])
    .meta({ description: '允许或拒绝的原因' }),
  isSuperAdmin: z.boolean().meta({ description: '被诊断用户是否为超级管理员' }),
  sources: z
    .array(
      z.object({
        ...grantFields,
        roleCode: CodeKeySchema.meta({ description: '提供该权限点的角色编码' }),
        permission: PermissionSchema,
        dataScope: DataScopeTypeSchema.meta({ description: '角色在该权限点上的数据范围' }),
        overridden: z.boolean().meta({ description: '是否覆盖了角色默认范围' }),
        matched: z.boolean().meta({ description: '该范围是否包含目标记录' }),
      }),
    )
    .meta({ description: '当前操作的角色授权及命中情况' }),
})
export type DiagnoseAccessOutput = z.infer<typeof DiagnoseAccessOutputSchema>

export const MAX_ROLES_PER_USER = 100
const userRoleIds = z.array(UuidSchema).max(MAX_ROLES_PER_USER)

export const CreateUserInputSchema = z.object({
  name: userFields.name,
  email: userFields.email.optional(),
  username: UsernameSchema.meta({ description: '登录用户名（创建时必填，全局唯一）' }),
  password: PasswordSchema.meta({ description: '初始登录密码（15~128 位）' }),
  mustChangePassword: z.boolean().default(true).meta({ description: '首次登录是否强制修改密码' }),
  departmentId: nullableField(userFields.departmentId)
    .optional()
    .meta({ description: '主部门，省略时默认操作者主部门，传空可创建无部门账号' }),
  departmentIds: departmentIds.optional().meta({ description: '其他任职部门，与主部门合并去重' }),
  departmentRoleIds: userRoleIds
    .optional()
    .meta({ description: '初始授予主部门的角色，必须明确主部门' }),
  status: userFields.status.default('active'),
  roleIds: userRoleIds
    .default([])
    .meta({ description: '账号级角色，含部门角色在内去重后最多 100 个' }),
})
export type CreateUserInput = z.infer<typeof CreateUserInputSchema>

/**
 * 用户 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const USER_PATCH_FIELDS = ['name', 'email', 'username', 'status'] as const

export const UpdateUserInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '用户 ID' }),
    name: patchField(userFields.name),
    email: patchField(userFields.email),
    username: patchField(
      UsernameSchema.meta({ description: '登录用户名（更新时非空，全局唯一）' }),
    ),
    departmentId: nullablePatchField(userFields.departmentId).meta({
      description: '替换主部门，保留原主部门为兼职时同时提交新增任职',
    }),
    addDepartmentIds: departmentIds.min(1).optional().meta({ description: '增量添加兼职任职' }),
    removeDepartmentIds: departmentIds
      .min(1)
      .optional()
      .meta({ description: '解除任职并撤销对应部门的授权' }),
    status: patchField(userFields.status),
  })
  .refine(
    ({ addDepartmentIds, removeDepartmentIds }) =>
      !addDepartmentIds?.some((id) => removeDepartmentIds?.includes(id)),
    '同一部门不能同时增加和解除任职',
  )
  .refine(
    (data) =>
      hasProvidedField(data, [
        ...USER_PATCH_FIELDS,
        'departmentId',
        'addDepartmentIds',
        'removeDepartmentIds',
      ]),
    {
      message: '更新请求至少需要提供一个有效字段',
    },
  )
export type UpdateUserInput = z.infer<typeof UpdateUserInputSchema>

export const AssignUserRolesInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '用户 ID' }),
    departmentId: UuidSchema.optional().meta({
      description: '只变更该任职部门的手动授权，省略时只变更账号级手动授权',
    }),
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
  newPassword: PasswordSchema.meta({ description: '重置后的初始密码（15~128 位）' }),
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
