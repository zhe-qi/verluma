import { sql } from 'drizzle-orm'
import {
  check,
  index,
  primaryKey,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uuid,
} from 'drizzle-orm/pg-core'

import { type ExportStage, type ExportJobType } from '@verluma/contract'
import {
  EXPORT_JOB_STATUSES,
  EXPORT_JOB_SOURCES,
  EXPORT_FILE_FORMATS,
} from '@verluma/contract/enums'

import { baseColumns, pgInstant } from '../columns.ts'
import { users } from './auth.ts'
import { resources } from './resources.ts'

export const exportJobStatusEnum = pgEnum('export_job_status', EXPORT_JOB_STATUSES)
export const exportJobSourceEnum = pgEnum('export_job_source', EXPORT_JOB_SOURCES)
export const exportFileFormatEnum = pgEnum('export_file_format', EXPORT_FILE_FORMATS)

/** 异步数据导出任务表（Hatchet 后台生成表格 -> 私有 S3 -> SSE 通知下载） */
export const exportJobs = pgTable(
  'export_jobs',
  {
    ...baseColumns,
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id'),
    jobType: text('job_type').$type<ExportJobType>().notNull(),
    source: exportJobSourceEnum('source').notNull().default('admin'),
    protocolVersion: integer('protocol_version'),
    stage: text('stage').$type<ExportStage>().notNull().default('prepare'),
    attempts: integer('attempts').notNull().default(0),
    attemptId: uuid('attempt_id'),
    runId: text('run_id'),
    policy: jsonb('policy').$type<Record<string, unknown>>(),
    deadlineAt: pgInstant('deadline_at'),
    snapshotExpiresAt: pgInstant('snapshot_expires_at'),
    snapshotDigest: text('snapshot_digest'),
    headers: jsonb('headers').$type<string[]>(),
    approvalId: uuid('approval_id'),
    status: exportJobStatusEnum('status').notNull().default('pending'),
    format: exportFileFormatEnum('format').notNull().default('csv'),
    filters: jsonb('filters').$type<Record<string, unknown> | null>(),
    resourceId: uuid('resource_id').references(() => resources.id, { onDelete: 'set null' }),
    rowCount: integer('row_count'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    completedAt: pgInstant('completed_at'),
  },
  (table) => [
    check(
      'export_jobs_row_count_non_negative',
      sql`${table.rowCount} IS NULL OR ${table.rowCount} >= 0`,
    ),
    check('export_jobs_attempts_ck', sql`${table.attempts}>=0`),
    check(
      'export_jobs_lifecycle_ck',
      sql`${table.protocolVersion} is distinct from 1 or (
      ${table.stage} in ('prepare','approval','publish','done','cancelled')
      and (${table.status} in ('succeeded','failed')) = (${table.completedAt} is not null)
      and (${table.status}<>'succeeded' or ${table.stage}='done')
      and (${table.status}<>'failed' or ${table.stage} in ('done','cancelled')))`,
    ),
    index('export_jobs_snapshot_due_idx')
      .on(table.snapshotExpiresAt, table.id)
      .where(
        sql`${table.status} in ('failed','succeeded') and ${table.snapshotExpiresAt} is not null`,
      ),
    index('export_jobs_owner_id_idx').on(table.ownerId),
    index('export_jobs_department_id_idx').on(table.departmentId),
    index('export_jobs_resource_id_idx').on(table.resourceId),
    index('export_jobs_status_created_idx').on(table.status, table.createdAt),
    index('export_jobs_completed_idx')
      .on(table.completedAt, table.id)
      .where(sql`${table.status} IN ('succeeded', 'failed')`),
    index('export_jobs_active_updated_idx')
      .on(table.status, table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'running')`),
  ],
)

export const exportRecords = pgTable(
  'export_records',
  {
    jobId: uuid('job_id')
      .notNull()
      .references(() => exportJobs.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    cells: jsonb('cells').$type<string[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.ordinal] })],
)

export const exportAttempts = pgTable(
  'export_attempts',
  {
    ...baseColumns,
    jobId: uuid('job_id')
      .notNull()
      .references(() => exportJobs.id, { onDelete: 'cascade' }),
    runId: text('run_id').notNull(),
    objectKey: text('object_key').notNull(),
    endedAt: pgInstant('ended_at'),
    outcome: text('outcome'),
  },
  (t) => [
    index('export_attempts_reclaim_idx')
      .on(t.jobId)
      .where(
        sql`${t.outcome} is distinct from 'succeeded' and ${t.outcome} is distinct from 'reclaimed'`,
      ),
    index('export_attempts_job_idx').on(t.jobId),
  ],
)
