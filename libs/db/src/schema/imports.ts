import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import {
  type ImportJobType,
  type UserImportIssue,
  type ImportStage,
  type ImportReportStatus,
} from '@verluma/contract'
import { IMPORT_JOB_STATUSES } from '@verluma/contract/enums'

import { baseColumns, pgInstant } from '../columns.ts'
import { users } from './auth.ts'
import { resources } from './resources.ts'

export const importJobStatusEnum = pgEnum('import_job_status', IMPORT_JOB_STATUSES)

type ImportSnapshot = {
  readonly columnOrder?: number[]
  readonly objectKey: string
  readonly sizeBytes: number
  readonly checksumSha256: string
  readonly etag: string | null
  readonly versionId: string | null
}

/** 异步数据导入任务表（S3 直传源文件 -> Hatchet 后台逐行解析写入 -> 错误报告下载） */
export const importJobs = pgTable(
  'import_jobs',
  {
    ...baseColumns,
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id'),
    jobType: text('job_type').$type<ImportJobType>().notNull(),
    status: importJobStatusEnum('status').notNull().default('pending'),
    originalFilename: text('original_filename').notNull(),
    sourceObjectKey: text('source_object_key').notNull(),
    sourceResourceId: uuid('source_resource_id').references(() => resources.id, {
      onDelete: 'set null',
    }),
    sourceEtag: text('source_etag'),
    sourceVersionId: text('source_version_id'),
    retiredValidation: jsonb('validation'),
    protocolVersion: integer('protocol_version'),
    policy: jsonb('policy'),
    stage: text('stage').$type<ImportStage>().notNull().default('preflight'),
    reportStatus: text('report_status').$type<ImportReportStatus>().notNull().default('none'),
    sourceSize: bigint('source_size', { mode: 'number' }),
    snapshot: jsonb('snapshot').$type<ImportSnapshot>(),
    validationId: uuid('validation_id'),
    confirmationDigest: text('confirmation_digest'),
    confirmedAt: pgInstant('confirmed_at'),
    validatedRows: integer('validated_rows'),
    checkpoint: bigint('checkpoint', { mode: 'number' }).notNull().default(0),
    deadlineAt: pgInstant('deadline_at'),
    queuedAt: pgInstant('queued_at'),
    attemptId: uuid('attempt_id'),
    attempts: integer('attempts').notNull().default(0),
    runId: text('run_id'),
    errorCode: text('error_code'),
    totalRows: integer('total_rows'),
    successRows: integer('success_rows'),
    failedRows: integer('failed_rows'),
    errorResourceId: uuid('error_resource_id').references(() => resources.id, {
      onDelete: 'set null',
    }),
    errorMessage: text('error_message'),
    recordsPrunedAt: pgInstant('records_pruned_at'),
    completedAt: pgInstant('completed_at'),
  },
  (table) => [
    check(
      'import_jobs_source_identity_required',
      sql`COALESCE(NULLIF(${table.sourceEtag}, ''), NULLIF(${table.sourceVersionId}, '')) IS NOT NULL`,
    ),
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
    check(
      'import_jobs_progress_ck',
      sql`${table.attempts}>=0 and ${table.checkpoint}>=0 and (${table.validatedRows} is null or ${table.validatedRows}>=0) and (${table.sourceSize} is null or ${table.sourceSize}>=0)`,
    ),
    check(
      'import_jobs_lifecycle_ck',
      sql`${table.protocolVersion} is distinct from 1 or (
      ${table.stage} in ('preflight','confirmation','commit','report','done','cancelled')
      and ${table.reportStatus} in ('none','pending','running','succeeded','failed')
      and (${table.status} in ('succeeded','partial_failed','failed')) = (${table.completedAt} is not null)
      and (${table.completedAt} is null or ${table.stage} in ('done','cancelled')))`,
    ),
    index('import_jobs_prune_idx')
      .on(table.completedAt, table.id)
      .where(sql`${table.recordsPrunedAt} is null and ${table.stage} in ('done','cancelled')`),
    index('import_jobs_owner_id_idx').on(table.ownerId),
    index('import_jobs_department_id_idx').on(table.departmentId),
    index('import_jobs_source_resource_id_idx').on(table.sourceResourceId),
    index('import_jobs_source_object_key_idx').on(table.sourceObjectKey),
    index('import_jobs_error_resource_id_idx').on(table.errorResourceId),
    index('import_jobs_status_created_idx').on(table.status, table.createdAt),
    index('import_jobs_completed_idx')
      .on(table.completedAt, table.id)
      .where(sql`${table.status} IN ('succeeded', 'partial_failed', 'failed')`),
    index('import_jobs_active_updated_idx')
      .on(table.status, table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'running')`),
  ],
)

/** 预检执行标识唯一绑定不可变快照。预检发布、正式写入与接管共用此表。 */
export const importRecords = pgTable(
  'import_records',
  {
    ...baseColumns,
    jobId: uuid('job_id')
      .notNull()
      .references(() => importJobs.id, { onDelete: 'cascade' }),
    validationId: uuid('validation_id').notNull(),
    sheet: text('sheet').notNull(),
    ordinal: bigint('ordinal', { mode: 'number' }).notNull(),
    line: bigint('line', { mode: 'number' }).notNull(),
    usernameKey: text('username_key'),
    emailKey: text('email_key'),
    accepted: boolean('accepted').notNull(),
    committed: boolean('committed').notNull().default(false),
    field: text('field').$type<NonNullable<UserImportIssue['field']>>(),
    code: text('code'),
    reason: text('reason'),
  },
  (table) => [
    uniqueIndex('import_records_order_uq').on(table.jobId, table.validationId, table.ordinal),
    uniqueIndex('import_records_username_uq')
      .on(table.validationId, table.usernameKey)
      .where(sql`${table.usernameKey} is not null`),
    uniqueIndex('import_records_email_uq')
      .on(table.validationId, table.emailKey)
      .where(sql`${table.emailKey} is not null`),
    index('import_records_issues_idx')
      .on(table.jobId, table.validationId, table.ordinal)
      .where(sql`${table.code} is not null`),
    check(
      'import_records_location',
      sql`${table.sheet} <> '' and ${table.ordinal} > 0 and ${table.line} > 1`,
    ),
  ],
)

/** 分阶段记录领取、回收与发布结果。上传前即登记私有对象键，支持崩溃回收。 */
export const importAttempts = pgTable(
  'import_attempts',
  {
    ...baseColumns,
    jobId: uuid('job_id')
      .notNull()
      .references(() => importJobs.id, { onDelete: 'cascade' }),
    stage: text('stage').$type<ImportStage>().notNull(),
    runId: text('run_id').notNull(),
    queuedAt: pgInstant('queued_at').notNull(),
    objectKey: text('object_key'),
    errorCode: text('error_code'),
    endedAt: pgInstant('ended_at'),
  },
  (table) => [
    check('import_attempts_stage_ck', sql`${table.stage} in ('preflight','commit','report')`),
    index('import_attempts_job_idx').on(table.jobId),
  ],
)
