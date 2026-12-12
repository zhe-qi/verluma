import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  EntityCreatedAtSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  compareIsoDateTimes,
} from '#core/primitives'
import { LoginLogEventSchema, LoginLogStatusSchema } from '#enums'

export const AuditLogSchema = z.object({
  id: EntityIdSchema,
  actorId: UuidSchema.nullable().meta({ description: '操作人用户 ID' }),
  actorName: NonEmptyStringSchema.max(100).meta({ description: '操作人姓名快照' }),
  departmentId: UuidSchema.nullable().meta({ description: '记录操作时的所属部门 ID 快照' }),
  action: NonEmptyStringSchema.max(100).meta({ description: 'Cedar 动作键或业务操作标识' }),
  resourceType: NonEmptyStringSchema.max(100).meta({ description: '目标资源类型' }),
  resourceId: z.string().max(128).nullable().meta({ description: '目标资源 ID' }),
  traceId: NonEmptyStringSchema.max(128).meta({ description: '全链路追踪 ID' }),
  ipAddress: z.string().max(128).nullable().meta({ description: '客户端 IP 地址' }),
  userAgent: z.string().max(512).nullable().meta({ description: '客户端 User-Agent' }),
  beforeSnapshot: z
    .record(z.string(), z.unknown())
    .nullable()
    .meta({ description: '变更前数据快照' }),
  afterSnapshot: z
    .record(z.string(), z.unknown())
    .nullable()
    .meta({ description: '变更后数据快照' }),
  createdAt: EntityCreatedAtSchema,
})
export type AuditLog = z.infer<typeof AuditLogSchema>

export const AuditLogSummarySchema = AuditLogSchema.omit({
  beforeSnapshot: true,
  afterSnapshot: true,
})
export type AuditLogSummary = z.infer<typeof AuditLogSummarySchema>

export const AUDIT_LOG_SORT_BY = ['createdAt', 'action', 'resourceType'] as const

export const ListAuditLogsInputSchema = createOffsetQuerySchema(AUDIT_LOG_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  action: z.string().trim().max(100).optional().meta({ description: '按操作动作键筛选' }),
  resourceType: z.string().trim().max(100).optional().meta({ description: '按目标资源类型筛选' }),
  traceId: z.string().trim().max(128).optional().meta({ description: '按全链路追踪 ID 筛选' }),
})
export type ListAuditLogsInput = z.infer<typeof ListAuditLogsInputSchema>

export const ListAuditLogsOutputSchema = createOffsetPageSchema(AuditLogSummarySchema)
export type ListAuditLogsOutput = z.infer<typeof ListAuditLogsOutputSchema>

export const AuditLogIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '审计日志 ID' }),
})

/** 登录日志：记录登录成功/失败、账号禁用/锁定与会话撤销等安全事件 */
export const LoginLogSchema = z.object({
  id: EntityIdSchema,
  userId: UuidSchema.nullable().meta({ description: '关联用户 ID' }),
  username: z.string().max(254).meta({ description: '登录账号快照' }),
  userName: z.string().max(100).nullable().meta({ description: '用户姓名快照' }),
  departmentId: UuidSchema.nullable().meta({ description: '记录登录事件时的所属部门 ID 快照' }),
  eventType: LoginLogEventSchema.meta({ description: '登录事件类型' }),
  status: LoginLogStatusSchema.meta({ description: '登录事件成败状态' }),
  failureReason: z.string().max(500).nullable().meta({ description: '失败原因说明' }),
  ipAddress: z.string().max(128).nullable().meta({ description: '客户端 IP 地址' }),
  userAgent: z.string().max(512).nullable().meta({ description: '客户端 User-Agent' }),
  traceId: z.string().max(128).meta({ description: '全链路追踪 ID' }),
  createdAt: EntityCreatedAtSchema,
})
export type LoginLog = z.infer<typeof LoginLogSchema>

export const LOGIN_LOG_SORT_BY = ['createdAt', 'eventType', 'status'] as const

export const ListLoginLogsInputSchema = createOffsetQuerySchema(LOGIN_LOG_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
})
  .extend({
    eventType: LoginLogEventSchema.optional().meta({ description: '按登录事件类型筛选' }),
    status: LoginLogStatusSchema.optional().meta({ description: '按登录事件成败状态筛选' }),
    username: z.string().trim().max(254).optional().meta({ description: '按登录账号快照筛选' }),
    ipAddress: z.string().trim().max(128).optional().meta({ description: '按客户端 IP 地址筛选' }),
    startAt: IsoDateTimeSchema.optional().meta({ description: '起始时间（含，UTC）' }),
    endAt: IsoDateTimeSchema.optional().meta({ description: '结束时间（不含，UTC）' }),
  })
  .refine(
    (query) => {
      if (query.startAt === undefined || query.endAt === undefined) {
        return true
      }
      return compareIsoDateTimes(query.startAt, query.endAt) < 0
    },
    { message: '登录日志时间区间必须满足 startAt 严格早于 endAt', path: ['startAt'] },
  )
export type ListLoginLogsInput = z.infer<typeof ListLoginLogsInputSchema>

export const ListLoginLogsOutputSchema = createOffsetPageSchema(LoginLogSchema)
export type ListLoginLogsOutput = z.infer<typeof ListLoginLogsOutputSchema>
