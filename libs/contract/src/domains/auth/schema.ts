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
  nullablePatchField,
  patchField,
} from '#core/primitives'
import { RecordStatusSchema } from '#enums'
import { PermissionSchema } from '#permissions'

/** 旧版头像直传参数上限（5 MiB） */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024

// 预留 multipart 封装空间，头像只传压缩后的二进制文件。
export const PROFILE_AVATAR_MAX_BYTES = 960 * 1024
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
  username: UsernameSchema.meta({ description: '登录用户名（全局唯一）' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '用户显示名称' }),
  avatarUrl: z.url().nullable().meta({ description: '头像地址' }),
  status: RecordStatusSchema.meta({ description: '账号启停状态' }),
  mustChangePassword: z.boolean().meta({ description: '是否要求首次登录/重置后强制修改密码' }),
  twoFactorEnabled: z.boolean().meta({ description: '是否已开启两步验证（2FA）' }),
  createdAt: EntityCreatedAtSchema,
})
export type AuthUser = z.infer<typeof AuthUserSchema>

/** 当前登录用户所属部门摘要，未安装部门模块时为 null（单租户 + 部门数据权限默认模型） */
export const AuthDepartmentSchema = z.object({
  id: UuidSchema.meta({ description: '部门 ID' }),
  code: CodeKeySchema.meta({ description: '部门唯一编码' }),
  name: NonEmptyStringSchema.max(100).meta({ description: '部门名称' }),
})
export type AuthDepartment = z.infer<typeof AuthDepartmentSchema>

const challenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const encoded = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/)
export const StepUpInputSchema = z.discriminatedUnion('method', [
  z.strictObject({
    challenge,
    method: z.literal('password'),
    password: z.string().min(1).max(256),
  }),
  z.strictObject({ challenge, method: z.literal('totp'), code: z.string().regex(/^\d{6}$/) }),
  z.strictObject({
    challenge,
    method: z.literal('passkey'),
    id: encoded,
    response: z.strictObject({
      clientDataJSON: encoded,
      authenticatorData: encoded,
      signature: encoded,
    }),
  }),
])
export type StepUpInput = z.infer<typeof StepUpInputSchema>
export const StepUpOutputSchema = z.object({ proof: challenge })

export const AuthMeOutputSchema = z.object({
  twoFactorAvailable: z
    .boolean()
    .optional()
    .meta({ description: '当前账号是否开放两步验证设置，未返回时关闭' }),
  twoFactorRequired: z
    .boolean()
    .optional()
    .meta({ description: '当前登录策略是否强制开启两步验证' }),
  user: AuthUserSchema.extend({
    enterpriseManaged: z.boolean().optional().meta({ description: '账号是否由企业身份来源托管' }),
  }).meta({ description: '当前登录用户信息' }),
  department: AuthDepartmentSchema.nullable().meta({
    description: '所属部门摘要，未安装部门模块时为 null',
  }),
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

/**
 * 个人资料 PATCH 可更新字段白名单（唯一真理源）：契约的“至少一个有效字段”校验与 repo 的局部更新载荷共用。
 */
export const AUTH_PROFILE_PATCH_FIELDS = ['name', 'email', 'avatarWebp'] as const

export const UpdateProfileInputSchema = z
  .object({
    name: patchField(AuthUserSchema.shape.name),
    email: patchField(AuthUserSchema.shape.email),
    avatarWebp: nullablePatchField(
      z
        .file()
        .mime('image/webp')
        .min(25)
        .max(PROFILE_AVATAR_MAX_BYTES)
        .meta({ description: '边长为 256、512 或 1024 像素的静态 WebP 文件，null 恢复默认头像' }),
    ),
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
  newPassword: PasswordSchema.meta({ description: '新登录密码（15~128 位）' }),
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

export const OnlineSessionSchema = z.object({
  id: EntityIdSchema,
  ipAddress: z.string().max(128).nullable().meta({ description: '登录来源 IP 地址' }),
  userAgent: z.string().max(512).nullable().meta({ description: '客户端 User-Agent' }),
  deviceBound: z.boolean().meta({ description: '是否已完成 DBSC 设备绑定' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '会话过期时间（UTC）' }),
  createdAt: EntityCreatedAtSchema,
  isCurrent: z.boolean().meta({ description: '是否为当前请求所属会话' }),
})
export type OnlineSession = z.infer<typeof OnlineSessionSchema>

export const ListOnlineSessionsOutputSchema = z.object({
  items: z.array(OnlineSessionSchema).meta({ description: '活跃在线会话列表' }),
})
export type ListOnlineSessionsOutput = z.infer<typeof ListOnlineSessionsOutputSchema>

export const AuthRevokeSessionInputSchema = z.object({
  id: UuidSchema.meta({ description: '会话 ID' }),
})
export type AuthRevokeSessionInput = z.infer<typeof AuthRevokeSessionInputSchema>

export const AuthRevokeSessionOutputSchema = z.object({
  id: UuidSchema.meta({ description: '已下线的会话 ID' }),
  revoked: z.literal(true).meta({ description: '下线确认标记' }),
})
export type AuthRevokeSessionOutput = z.infer<typeof AuthRevokeSessionOutputSchema>

export const AuthRevokeOtherSessionsOutputSchema = z.object({
  revokedCount: z.int().min(0).meta({ description: '已下线的其他设备会话数量' }),
})
export type AuthRevokeOtherSessionsOutput = z.infer<typeof AuthRevokeOtherSessionsOutputSchema>
