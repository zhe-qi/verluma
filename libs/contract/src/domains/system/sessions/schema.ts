import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  EmailSchema,
  EntityCreatedAtSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UsernameSchema,
  UuidSchema,
} from '#core/primitives'

export const OnlineSessionSchema = z.object({
  id: EntityIdSchema,
  userId: UuidSchema.meta({ description: '关联用户 ID' }),
  userName: NonEmptyStringSchema.max(100).meta({ description: '用户显示名称' }),
  username: UsernameSchema.nullable().meta({ description: '登录用户名' }),
  userEmail: EmailSchema.nullable().meta({ description: '联系邮箱（选填）' }),
  departmentId: UuidSchema.nullable().meta({ description: '所属部门 ID' }),
  ipAddress: z.string().max(128).nullable().meta({ description: '登录来源 IP 地址' }),
  userAgent: z.string().max(512).nullable().meta({ description: '客户端 User-Agent' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '会话过期时间（UTC）' }),
  createdAt: EntityCreatedAtSchema,
  isCurrent: z.boolean().meta({ description: '是否为当前请求所属会话' }),
})
export type OnlineSession = z.infer<typeof OnlineSessionSchema>

export const SESSION_SORT_BY = ['createdAt', 'expiresAt'] as const

export const ListSessionsInputSchema = createOffsetQuerySchema(SESSION_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  userId: UuidSchema.optional().meta({ description: '按用户 ID 筛选' }),
})
export type ListSessionsInput = z.infer<typeof ListSessionsInputSchema>

export const ListSessionsOutputSchema = createOffsetPageSchema(OnlineSessionSchema)
export type ListSessionsOutput = z.infer<typeof ListSessionsOutputSchema>

export const RevokeSessionInputSchema = z.object({
  id: UuidSchema.meta({ description: '会话 ID' }),
})

export const RevokeSessionOutputSchema = z.object({
  id: UuidSchema.meta({ description: '已踢出下线的会话 ID' }),
  revoked: z.literal(true).meta({ description: '踢出确认标记' }),
})
