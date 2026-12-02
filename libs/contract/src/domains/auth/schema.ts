import { z } from 'zod'

import {
  CodeKeySchema,
  EmailSchema,
  EntityCreatedAtSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PasswordSchema,
  UsernameSchema,
  UuidSchema,
  hasProvidedField,
  patchField,
} from '#core/primitives'
import { DataScopeTypeSchema, RecordStatusSchema } from '#enums'
import { PermissionSchema } from '#permissions'

/** 头像允许的最大字节数（5 MiB），直传与回写共用同一上限 */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024

const AVATAR_MIME_PATTERN = /^image\/(?:png|jpeg|webp|gif|avif)$/

/** 头像图片 MIME 类型（拒绝 SVG 等可执行脚本的图片格式） */
export const AvatarMimeTypeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(128)
  .regex(AVATAR_MIME_PATTERN, '头像仅支持 PNG / JPEG / WebP / GIF / AVIF 图片')

export const AuthUserSchema = z.object({
  id: EntityIdSchema,
  email: EmailSchema.nullable().meta({ description: '联系邮箱（选填）' }),
  username: UsernameSchema.nullable().meta({
    description: '登录用户名（全局唯一，历史账号可能为空）',
  }),
  name: NonEmptyStringSchema.max(100).meta({ description: '用户显示名称' }),
  avatarUrl: z.url().nullable().meta({ description: '头像地址' }),
  status: RecordStatusSchema.meta({ description: '账号启停状态' }),
  mustChangePassword: z.boolean().meta({ description: '是否要求首次登录/重置后强制修改密码' }),
  twoFactorEnabled: z.boolean().meta({ description: '是否已开启两步验证（2FA）' }),
  createdAt: EntityCreatedAtSchema,
})
export type AuthUser = z.infer<typeof AuthUserSchema>

/** 当前登录用户所属部门摘要（单租户 + 部门数据权限默认模型） */
export const AuthDepartmentSchema = z.object({
  id: UuidSchema.meta({ description: '部门 ID' }),
  code: CodeKeySchema.meta({ description: '部门唯一编码' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '部门名称' }),
})
export type AuthDepartment = z.infer<typeof AuthDepartmentSchema>

export const AuthMeOutputSchema = z.object({
  user: AuthUserSchema.meta({ description: '当前登录用户信息' }),
  department: AuthDepartmentSchema.nullable().meta({ description: '所属部门摘要' }),
  dataScope: DataScopeTypeSchema.meta({ description: '当前生效的数据权限范围' }),
  roles: z.array(CodeKeySchema).meta({ description: '已分配角色编码列表' }),
  permissions: z.array(PermissionSchema).meta({ description: '已授权权限动作键列表' }),
  isSuperAdmin: z.boolean().meta({ description: '是否为超级管理员' }),
})
export type AuthMeOutput = z.infer<typeof AuthMeOutputSchema>

/** 申请当前登录用户头像的 S3 直传预签名地址 */
export const AvatarPresignUploadInputSchema = z.object({
  mimeType: AvatarMimeTypeSchema.meta({ description: '头像图片 MIME 类型' }),
  sizeBytes: z.int().min(1).max(AVATAR_MAX_BYTES).meta({ description: '头像图片字节数' }),
})
export type AvatarPresignUploadInput = z.infer<typeof AvatarPresignUploadInputSchema>

export const AvatarPresignUploadOutputSchema = z.object({
  objectKey: NonEmptyStringSchema.max(512).meta({ description: '直传对象键（确认时回传）' }),
  uploadUrl: z.url().meta({ description: '短有效期预签名直传 URL' }),
  method: z.literal('PUT').meta({ description: '直传 HTTP 方法' }),
  headers: z.record(z.string(), z.string()).meta({ description: '直传时必须携带的请求头' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
})
export type AvatarPresignUploadOutput = z.infer<typeof AvatarPresignUploadOutputSchema>

/** 回写头像：传对象键启用新头像，传 null 恢复默认头像 */
export const UpdateAvatarInputSchema = z.object({
  objectKey: NonEmptyStringSchema.max(512)
    .nullable()
    .meta({ description: '直传完成的对象键；null 表示恢复默认头像' }),
})
export type UpdateAvatarInput = z.infer<typeof UpdateAvatarInputSchema>

export const UpdateAvatarOutputSchema = z.object({
  avatarUrl: z.url().nullable().meta({ description: '可立即渲染的头像 URL（默认头像为 null）' }),
})
export type UpdateAvatarOutput = z.infer<typeof UpdateAvatarOutputSchema>

/**
 * 个人资料 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const AUTH_PROFILE_PATCH_FIELDS = ['name', 'email'] as const

const profileFields = {
  name: NonEmptyStringSchema.max(100).meta({ description: '用户显示名称' }),
  email: EmailSchema.nullable().meta({ description: '联系邮箱（选填）' }),
} as const

export const UpdateProfileInputSchema = z
  .object({
    name: patchField(profileFields.name),
    email: patchField(profileFields.email),
  })
  .refine((data) => hasProvidedField(data, AUTH_PROFILE_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
export type UpdateProfileInput = z.infer<typeof UpdateProfileInputSchema>

export const ChangePasswordInputSchema = z.object({
  currentPassword: z
    .string()
    .min(1)
    .max(128)
    .meta({ description: '当前登录密码（用于二次确认身份）' }),
  newPassword: PasswordSchema.meta({ description: '新登录密码（8~128 位）' }),
  revokeOtherSessions: z
    .boolean()
    .default(true)
    .meta({ description: '修改密码后是否强制下线其他登录会话' }),
})
export type ChangePasswordInput = z.infer<typeof ChangePasswordInputSchema>

export const ChangePasswordOutputSchema = z.object({
  changed: z.literal(true).meta({ description: '密码修改完成标记' }),
})
export type ChangePasswordOutput = z.infer<typeof ChangePasswordOutputSchema>
