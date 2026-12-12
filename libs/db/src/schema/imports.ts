import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import { type ImportJobType, type UserImportIssue } from '@verluma/contract'

import { baseColumns, pgInstant } from '../columns.ts'
import { users } from './auth.ts'
import { importJobStatusEnum } from './enums.ts'
import { resources } from './resources.ts'

type ImportValidation = {
  readonly sha256: string
  readonly accepted: readonly number[]
  readonly rejected: readonly (Omit<UserImportIssue, 'rowNumber'> & { readonly index: number })[]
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
    validation: jsonb('validation').$type<ImportValidation>(),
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
