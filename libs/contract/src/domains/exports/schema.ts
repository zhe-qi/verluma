import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  nullableField,
} from '#core/primitives'
import { ExportFileFormatSchema, ExportJobStatusSchema } from '#enums'

export const EXPORT_JOB_TYPES = ['dicts', 'params', 'audit_logs', 'login_logs', 'users'] as const
export const ExportJobTypeSchema = z.enum(EXPORT_JOB_TYPES)
export type ExportJobType = z.infer<typeof ExportJobTypeSchema>

const exportJobFields = {
  jobType: ExportJobTypeSchema.meta({ description: '导出业务类型' }),
  filters: z.record(z.string(), z.unknown()).meta({ description: '导出筛选条件快照' }),
  resourceId: UuidSchema.meta({ description: '生成的私有 S3 文件资源 ID' }),
} as const

export const ExportJobSchema = z.object({
  ...entityBaseFields,
  ownerId: UuidSchema.meta({ description: '任务发起人用户 ID' }),
  departmentId: UuidSchema.nullable().meta({ description: '归属部门 ID' }),
  jobType: exportJobFields.jobType,
  status: ExportJobStatusSchema.meta({ description: '任务执行状态' }),
  format: ExportFileFormatSchema.meta({ description: '导出文件格式（csv / xlsx）' }),
  filters: nullableField(exportJobFields.filters),
  resourceId: nullableField(exportJobFields.resourceId),
  watermarkRecordId: UuidSchema.nullable().meta({ description: '关联的水印溯源记录 ID' }),
  traceCode: z.string().max(32).nullable().meta({ description: '关联的水印短追踪码' }),
  rowCount: z.int().min(0).nullable().meta({ description: '导出总行数' }),
  errorMessage: z.string().max(1000).nullable().meta({ description: '失败原因说明' }),
  completedAt: IsoDateTimeSchema.nullable().meta({ description: '完成时间（UTC）' }),
})
export type ExportJob = z.infer<typeof ExportJobSchema>

export const EXPORT_JOB_SORT_BY = ['createdAt', 'updatedAt', 'status'] as const

export const ListExportJobsInputSchema = createOffsetQuerySchema(EXPORT_JOB_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  jobType: ExportJobTypeSchema.optional().meta({ description: '按导出业务类型筛选' }),
  status: ExportJobStatusSchema.optional().meta({ description: '按任务执行状态筛选' }),
})
export type ListExportJobsInput = z.infer<typeof ListExportJobsInputSchema>

export const ListExportJobsOutputSchema = createOffsetPageSchema(ExportJobSchema)
export type ListExportJobsOutput = z.infer<typeof ListExportJobsOutputSchema>

export const ExportJobIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '导出任务 ID' }),
})

export const CreateExportJobInputSchema = z.object({
  jobType: exportJobFields.jobType,
  format: ExportFileFormatSchema.default('csv').meta({ description: '导出文件格式（csv / xlsx）' }),
  filters: exportJobFields.filters.optional(),
})
export type CreateExportJobInput = z.infer<typeof CreateExportJobInputSchema>

export const ExportDownloadOutputSchema = z.object({
  jobId: UuidSchema.meta({ description: '导出任务 ID' }),
  resourceId: exportJobFields.resourceId,
  filename: NonEmptyStringSchema.max(255).meta({ description: '建议下载文件名' }),
  downloadUrl: z.url().meta({ description: '短有效期预签名下载 URL' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
})
export type ExportDownloadOutput = z.infer<typeof ExportDownloadOutputSchema>
