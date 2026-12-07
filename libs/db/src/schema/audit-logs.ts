import { sql } from 'drizzle-orm'
import { index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import { pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'
import { departments } from './departments.ts'
import { loginLogEventEnum, loginLogStatusEnum } from './enums.ts'

/** 关键管理操作审计日志表（记录操作前后值快照与链路 traceId） */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuidV7PrimaryKey(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorName: text('actor_name').notNull(),
    departmentId: uuid('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    traceId: text('trace_id').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    beforeSnapshot: jsonb('before_snapshot').$type<Record<string, unknown> | null>(),
    afterSnapshot: jsonb('after_snapshot').$type<Record<string, unknown> | null>(),
    aiExecutionIds: uuid('ai_execution_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    createdAt: pgInstantNow('created_at'),
  },
  (table) => [
    index('audit_logs_actor_id_idx').on(table.actorId),
    index('audit_logs_department_id_idx').on(table.departmentId),
    index('audit_logs_resource_idx').on(table.resourceType, table.resourceId),
    index('audit_logs_created_at_idx').on(table.createdAt),
    index('audit_logs_trace_id_idx').on(table.traceId),
  ],
)

/** 登录日志表（记录登录成功/失败、账号禁用/锁定与会话撤销等安全事件） */
export const loginLogs = pgTable(
  'login_logs',
  {
    id: uuidV7PrimaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    username: text('username').notNull(),
    userName: text('user_name'),
    departmentId: uuid('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    eventType: loginLogEventEnum('event_type').notNull(),
    status: loginLogStatusEnum('status').notNull(),
    failureReason: text('failure_reason'),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    traceId: text('trace_id').notNull(),
    createdAt: pgInstantNow('created_at'),
  },
  (table) => [
    index('login_logs_user_id_idx').on(table.userId),
    index('login_logs_department_id_idx').on(table.departmentId),
    index('login_logs_event_type_created_idx').on(table.eventType, table.createdAt),
    index('login_logs_username_created_idx').on(table.username, table.createdAt),
    index('login_logs_ip_address_created_idx').on(table.ipAddress, table.createdAt),
    index('login_logs_created_at_idx').on(table.createdAt),
    index('login_logs_trace_id_idx').on(table.traceId),
  ],
)
