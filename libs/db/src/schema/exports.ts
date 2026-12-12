import { sql } from 'drizzle-orm'
import { check, index, integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import { type ExportJobType } from '@verluma/contract'

import { baseColumns, pgInstant } from '../columns.ts'
import { users } from './auth.ts'
import { exportFileFormatEnum, exportJobSourceEnum, exportJobStatusEnum } from './enums.ts'
import { resources } from './resources.ts'

/** 异步数据导出任务表（Hatchet 后台生成 CSV -> 私有 S3 -> SSE 通知下载） */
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
    index('export_jobs_completed_idx')
      .on(table.completedAt, table.id)
      .where(sql`${table.status} IN ('succeeded', 'failed')`),
    index('export_jobs_active_updated_idx')
      .on(table.status, table.updatedAt)
      .where(sql`${table.status} IN ('pending', 'running')`),
  ],
)
