import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { type ExportJobType, type ImportJobType } from '@verluma/contract'

import { baseColumns, pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'
import {
  exportFileFormatEnum,
  exportJobSourceEnum,
  exportJobStatusEnum,
  idempotencyStatusEnum,
  importJobStatusEnum,
  loginLogEventEnum,
  loginLogStatusEnum,
  webhookEventStatusEnum,
} from './enums.ts'
import { departments } from './org.ts'
import { resources } from './platform.ts'

/** 第三方 Webhook 验签落库与幂等去重表 */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuidV7PrimaryKey(),
    provider: text('provider').notNull(),
    merchantAccount: text('merchant_account').notNull(),
    eventId: text('event_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: webhookEventStatusEnum('status').notNull().default('received'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    receivedAt: pgInstantNow('received_at'),
    processingStartedAt: pgInstant('processing_started_at'),
    processedAt: pgInstant('processed_at'),
  },
  (table) => [
    check('webhook_events_attempts_non_negative', sql`${table.attempts} >= 0`),
    uniqueIndex('webhook_events_dedup_uq').on(table.provider, table.merchantAccount, table.eventId),
    index('webhook_events_reconcile_idx').on(table.status, table.receivedAt),
  ],
)

/** 第三方 Webhook 持久去重墓碑表（清理过期载荷后仍保留上游三元组身份，防止超期重放触发重复副作用） */
export const webhookEventDedups = pgTable(
  'webhook_event_dedups',
  {
    provider: text('provider').notNull(),
    merchantAccount: text('merchant_account').notNull(),
    eventId: text('event_id').notNull(),
    receivedAt: pgInstantNow('received_at'),
  },
  (table) => [
    primaryKey({
      name: 'webhook_event_dedups_pk',
      columns: [table.provider, table.merchantAccount, table.eventId],
    }),
  ],
)

/** 写操作 `Idempotency-Key` 三态幂等表（`in_flight | succeeded | failed`，默认 24h TTL） */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuidV7PrimaryKey(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: idempotencyStatusEnum('status').notNull().default('in_flight'),
    leaseToken: uuid('lease_token'),
    responseStatus: integer('response_status'),
    responseHeaders: jsonb('response_headers').$type<Record<string, string> | null>(),
    responseBody: jsonb('response_body').$type<unknown>(),
    expiresAt: pgInstant('expires_at').notNull(),
    createdAt: pgInstantNow('created_at'),
    updatedAt: pgInstantNow('updated_at'),
  },
  (table) => [
    uniqueIndex('idempotency_keys_scope_key_uq').on(table.scope, table.key),
    index('idempotency_keys_expires_at_idx').on(table.expiresAt),
  ],
)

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

/** 异步数据导出任务表（Hatchet 后台生成 CSV -> 私有 S3 -> SSE 通知下载） */
export const exportJobs = pgTable(
  'export_jobs',
  {
    ...baseColumns,
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    jobType: text('job_type').$type<ExportJobType>().notNull(),
    source: exportJobSourceEnum('source').notNull().default('admin'),
    scopeEnforced: boolean('scope_enforced').notNull().default(true),
    status: exportJobStatusEnum('status').notNull().default('pending'),
    format: exportFileFormatEnum('format').notNull().default('csv'),
    filters: jsonb('filters').$type<Record<string, unknown> | null>(),
    resourceId: uuid('resource_id').references(() => resources.id, { onDelete: 'set null' }),
    rowCount: integer('row_count'),
    errorMessage: text('error_message'),
    completedAt: pgInstant('completed_at'),
  },
  (table) => [
    check(
      'export_jobs_row_count_non_negative',
      sql`${table.rowCount} IS NULL OR ${table.rowCount} >= 0`,
    ),
    index('export_jobs_owner_id_idx').on(table.ownerId),
    index('export_jobs_department_id_idx').on(table.departmentId),
    index('export_jobs_resource_id_idx').on(table.resourceId),
    index('export_jobs_status_created_idx').on(table.status, table.createdAt),
    index('export_jobs_active_updated_idx')
      .on(table.status, table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'running')`),
  ],
)

/** 异步数据导入任务表（S3 直传源文件 -> Hatchet 后台逐行解析写入 -> 错误报告下载） */
export const importJobs = pgTable(
  'import_jobs',
  {
    ...baseColumns,
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
    jobType: text('job_type').$type<ImportJobType>().notNull(),
    status: importJobStatusEnum('status').notNull().default('pending'),
    originalFilename: text('original_filename').notNull(),
    sourceObjectKey: text('source_object_key').notNull(),
    sourceResourceId: uuid('source_resource_id').references(() => resources.id, {
      onDelete: 'set null',
    }),
    sourceEtag: text('source_etag'),
    sourceVersionId: text('source_version_id'),
    totalRows: integer('total_rows'),
    successRows: integer('success_rows'),
    failedRows: integer('failed_rows'),
    errorResourceId: uuid('error_resource_id').references(() => resources.id, {
      onDelete: 'set null',
    }),
    errorMessage: text('error_message'),
    completedAt: pgInstant('completed_at'),
  },
  (table) => [
    check(
      'import_jobs_rows_non_negative',
      sql`(${table.totalRows} IS NULL OR ${table.totalRows} >= 0)
        AND (${table.successRows} IS NULL OR ${table.successRows} >= 0)
        AND (${table.failedRows} IS NULL OR ${table.failedRows} >= 0)`,
    ),
    check(
      'import_jobs_rows_within_total',
      sql`${table.totalRows} IS NULL
        OR COALESCE(${table.successRows}, 0) + COALESCE(${table.failedRows}, 0) <= ${table.totalRows}`,
    ),
    index('import_jobs_owner_id_idx').on(table.ownerId),
    index('import_jobs_department_id_idx').on(table.departmentId),
    index('import_jobs_source_resource_id_idx').on(table.sourceResourceId),
    index('import_jobs_source_object_key_idx').on(table.sourceObjectKey),
    index('import_jobs_error_resource_id_idx').on(table.errorResourceId),
    index('import_jobs_status_created_idx').on(table.status, table.createdAt),
    index('import_jobs_active_updated_idx')
      .on(table.status, table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'running')`),
  ],
)
