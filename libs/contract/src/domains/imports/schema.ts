import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
} from '#core/primitives'
import { ExportFileFormatSchema, ImportJobStatusSchema } from '#enums'

import { MimeTypeSchema } from '../resources/schema.ts'

export const IMPORT_JOB_TYPES = ['users'] as const
export const ImportJobTypeSchema = z
  .enum(IMPORT_JOB_TYPES)
  .meta({ description: '异步导入业务类型枚举' })
export type ImportJobType = z.infer<typeof ImportJobTypeSchema>

export const ImportJobSchema = z.object({
  ...entityBaseFields,
  ownerId: UuidSchema.meta({ description: '任务发起人用户 ID' }),
  departmentId: UuidSchema.nullable().meta({ description: '创建任务时的归属部门 ID 快照' }),
  jobType: ImportJobTypeSchema.meta({ description: '导入业务类型' }),
  status: ImportJobStatusSchema.meta({ description: '任务执行状态' }),
  originalFilename: NonEmptyStringSchema.max(255).meta({ description: '原始上传文件名' }),
  sourceObjectKey: NonEmptyStringSchema.max(512).meta({ description: '导入源文件 S3 对象键' }),
  totalRows: z.int().min(0).nullable().meta({ description: '导入总行数' }),
  validatedRows: z.int().min(0).optional().meta({ description: '提交时预校验通过的行数' }),
  successRows: z.int().min(0).nullable().meta({ description: '成功导入行数' }),
  failedRows: z.int().min(0).nullable().meta({ description: '导入失败行数' }),
  errorResourceId: UuidSchema.nullable().meta({ description: '错误报告文件资源 ID' }),
  errorMessage: z.string().max(1000).nullable().meta({ description: '失败原因说明' }),
  completedAt: IsoDateTimeSchema.nullable().meta({ description: '完成时间（UTC）' }),
})
export type ImportJob = z.infer<typeof ImportJobSchema>

export const IMPORT_JOB_SORT_BY = ['createdAt', 'updatedAt', 'status'] as const

export const ListImportJobsInputSchema = createOffsetQuerySchema(IMPORT_JOB_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  jobType: ImportJobTypeSchema.optional().meta({ description: '按导入业务类型筛选' }),
  status: ImportJobStatusSchema.optional().meta({ description: '按任务执行状态筛选' }),
})
export type ListImportJobsInput = z.infer<typeof ListImportJobsInputSchema>

export const ListImportJobsOutputSchema = createOffsetPageSchema(ImportJobSchema)
export type ListImportJobsOutput = z.infer<typeof ListImportJobsOutputSchema>

export const ImportJobIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '导入任务 ID' }),
})

export const DownloadImportTemplateInputSchema = z.object({
  jobType: ImportJobTypeSchema.meta({ description: '导入业务类型' }),
  format: ExportFileFormatSchema.default('xlsx').meta({
    description: '模板文件格式（csv / xlsx）',
  }),
})
export type DownloadImportTemplateInput = z.infer<typeof DownloadImportTemplateInputSchema>

export const DownloadImportTemplateOutputSchema = z.object({
  filename: NonEmptyStringSchema.max(255).meta({ description: '建议下载文件名' }),
  mimeType: NonEmptyStringSchema.max(128).meta({ description: '模板文件 MIME 类型' }),
  contentBase64: NonEmptyStringSchema.max(10_000_000).meta({
    description: '模板文件内容（Base64 编码，最大 10 MB）',
  }),
})
export type DownloadImportTemplateOutput = z.infer<typeof DownloadImportTemplateOutputSchema>

export const IMPORT_MAX_FILE_BYTES = 20 * 1024 * 1024
export const IMPORT_MAX_ROWS = 2_000

export const USER_IMPORT_HEADERS = [
  '用户名',
  '姓名',
  '邮箱',
  '初始密码',
  '部门编码',
  '角色编码(逗号分隔)',
  '状态(active/disabled)',
] as const

export const USER_IMPORT_FIELDS = [
  'username',
  'name',
  'email',
  'password',
  'departmentCode',
  'roleCodes',
  'status',
] as const

export const UserImportIssueSchema = z.object({
  rowNumber: z.int().min(2),
  field: z.enum(USER_IMPORT_FIELDS),
  reason: z.string(),
})
export type UserImportIssue = z.infer<typeof UserImportIssueSchema>

export const PresignImportUploadInputSchema = z.object({
  jobType: ImportJobTypeSchema.meta({ description: '导入业务类型' }),
  filename: NonEmptyStringSchema.max(255).meta({ description: '原始上传文件名' }),
  mimeType: MimeTypeSchema.meta({ description: '上传文件 MIME 类型' }),
  sizeBytes: z.int().min(1).max(IMPORT_MAX_FILE_BYTES).meta({
    description: '上传文件字节数（上限 20 MiB）',
  }),
})
export type PresignImportUploadInput = z.infer<typeof PresignImportUploadInputSchema>

export const PresignImportUploadOutputSchema = z.object({
  objectKey: NonEmptyStringSchema.max(512).meta({ description: '直传对象键（创建任务时回传）' }),
  uploadUrl: z.url().meta({ description: '短有效期预签名直传 URL' }),
  method: z.literal('PUT').meta({ description: '直传 HTTP 方法' }),
  headers: z.record(z.string(), z.string()).meta({ description: '直传时必须携带的请求头' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
})
export type PresignImportUploadOutput = z.infer<typeof PresignImportUploadOutputSchema>

export const ValidateImportSourceInputSchema = z.strictObject({
  jobType: ImportJobTypeSchema.meta({ description: '导入业务类型' }),
  sourceObjectKey: NonEmptyStringSchema.max(512).meta({ description: '导入源文件 S3 对象键' }),
  originalFilename: NonEmptyStringSchema.max(255).meta({ description: '原始上传文件名' }),
})
export type ValidateImportSourceInput = z.infer<typeof ValidateImportSourceInputSchema>

export const ValidateImportSourceOutputSchema = z.object({
  validationId: UuidSchema,
  totalRows: z.int().min(0).max(IMPORT_MAX_ROWS),
  validatedRows: z.int().min(0).max(IMPORT_MAX_ROWS),
  issues: z.array(UserImportIssueSchema).max(IMPORT_MAX_ROWS),
})
export type ValidateImportSourceOutput = z.infer<typeof ValidateImportSourceOutputSchema>

export const CreateImportJobInputSchema = ValidateImportSourceInputSchema.extend({
  validationId: UuidSchema.meta({ description: '服务端签发的导入校验记录 ID' }),
  confirmedRows: z
    .int()
    .min(1)
    .max(IMPORT_MAX_ROWS)
    .meta({ description: '用户确认导入的通过行数' }),
})
export type CreateImportJobInput = z.infer<typeof CreateImportJobInputSchema>

export const PresignImportErrorReportOutputSchema = z.object({
  jobId: UuidSchema.meta({ description: '导入任务 ID' }),
  resourceId: UuidSchema.meta({ description: '错误报告文件资源 ID' }),
  filename: NonEmptyStringSchema.max(255).meta({ description: '建议下载文件名' }),
  downloadUrl: z.url().meta({ description: '短有效期预签名下载 URL' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
})
export type PresignImportErrorReportOutput = z.infer<typeof PresignImportErrorReportOutputSchema>
