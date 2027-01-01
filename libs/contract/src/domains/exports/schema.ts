import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  nullableField,
  presignedDownloadFields,
} from '#core/primitives'
import {
  ExportFileFormatSchema,
  ExportJobStatusSchema,
  RecordStatusSchema,
  LoginLogEventSchema,
  LoginLogStatusSchema,
  ParamValueTypeSchema,
} from '#enums'

import type { Permission } from '../../permissions.ts'
import { ListUsersInputSchema } from '../users/schema.ts'

export const ExportFormatsOutputSchema = z.object({
  formats: z
    .array(ExportFileFormatSchema)
    .meta({ description: '当前可用于导出的文件格式，空数组表示暂不可用' }),
})

export const ExportStageSchema = z.enum(['prepare', 'approval', 'publish', 'done', 'cancelled'])
export type ExportStage = z.infer<typeof ExportStageSchema>

export const USER_EXPORT_COLUMNS = ['name', 'email', 'username', 'status', 'createdAt'] as const
const UserExportColumnsSchema = z
  .array(z.enum(USER_EXPORT_COLUMNS))
  .min(1)
  .max(USER_EXPORT_COLUMNS.length)
  .refine((columns) => new Set(columns).size === columns.length, '导出字段不能重复')
export type UserExportColumn = (typeof USER_EXPORT_COLUMNS)[number]

const UsersExportFiltersSchema = z.strictObject(
  ListUsersInputSchema.pick({ keyword: true, status: true, departmentId: true }).shape,
)
export const CreateUsersExportInputSchema = z.strictObject({
  format: ExportFileFormatSchema,
  filters: UsersExportFiltersSchema,
  columns: UserExportColumnsSchema,
})
export type CreateUsersExportInput = z.infer<typeof CreateUsersExportInputSchema>

export const EXPORT_JOB_TYPES = ['dicts', 'params', 'audit_logs', 'login_logs', 'users'] as const
export const ExportJobTypeSchema = z.enum(EXPORT_JOB_TYPES)
export type ExportJobType = z.infer<typeof ExportJobTypeSchema>

/** 各导出任务类型对应的目标业务读权限（创建与 Worker 执行双端强制校验） */
export const EXPORT_JOB_READ_PERMISSION = {
  users: 'user:read',
  audit_logs: 'audit:read',
  dicts: 'dict:read',
  params: 'param:read',
  login_logs: 'audit:read',
} as const satisfies Record<ExportJobType, Permission>

const exportJobFields = {
  jobType: ExportJobTypeSchema.meta({ description: '导出业务类型' }),
  filters: z.record(z.string(), z.unknown()).meta({ description: '导出筛选条件快照' }),
  resourceId: UuidSchema.meta({ description: '生成的私有 S3 文件资源 ID' }),
} as const

export const ExportJobSchema = z.object({
  ...entityBaseFields,
  ownerId: UuidSchema.meta({ description: '任务发起人用户 ID' }),
  departmentId: UuidSchema.nullable().meta({ description: '创建任务时的归属部门 ID 快照' }),
  jobType: exportJobFields.jobType,
  stage: ExportStageSchema.meta({ description: '准备快照、待审批、发布或终态' }),
  attempts: z.int().nonnegative().meta({ description: '已领取的执行次数' }),
  approvalId: UuidSchema.nullable().meta({ description: '已绑定的审批实例 ID' }),
  deadlineAt: IsoDateTimeSchema.nullable().meta({ description: '当前阶段截止时间' }),
  status: ExportJobStatusSchema.meta({ description: '任务执行状态' }),
  format: ExportFileFormatSchema.meta({ description: '导出文件格式（csv / xlsx）' }),
  filters: nullableField(exportJobFields.filters),
  columns: UserExportColumnsSchema.optional().meta({ description: '用户列表提交的导出字段及顺序' }),
  resourceId: nullableField(exportJobFields.resourceId),
  rowCount: z.int().min(0).nullable().meta({ description: '导出总行数' }),
  errorCode: z.string().nullable().meta({ description: '脱敏的导出阶段错误码' }),
  errorMessage: z.string().max(1000).nullable().meta({ description: '失败原因说明' }),
  completedAt: IsoDateTimeSchema.nullable().meta({ description: '完成时间（UTC）' }),
})
export type ExportJob = z.infer<typeof ExportJobSchema>

export const EXPORT_JOB_SORT_BY = ['createdAt', 'updatedAt', 'status'] as const

export const ListExportJobsInputSchema = createOffsetQuerySchema(EXPORT_JOB_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  onlyMine: z.boolean().optional().meta({ description: '仅本人发起' }),
  stage: ExportStageSchema.optional().meta({ description: '按任务阶段筛选' }),
  jobType: ExportJobTypeSchema.optional().meta({ description: '按导出业务类型筛选' }),
  status: ExportJobStatusSchema.optional().meta({ description: '按任务执行状态筛选' }),
})
export type ListExportJobsInput = z.infer<typeof ListExportJobsInputSchema>

export const ListExportJobsOutputSchema = createOffsetPageSchema(ExportJobSchema).extend({
  fullUsersApprovalRequired: z
    .boolean()
    .optional()
    .meta({ description: '按用户任务查询时，当前范围下无筛选导出是否需要审批' }),
})
export type ListExportJobsOutput = z.infer<typeof ListExportJobsOutputSchema>

export const ExportJobIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '导出任务 ID' }),
})

const keyword = z.string().trim().min(1).max(128).optional()
export const EXPORT_FILTER_SCHEMAS = {
  dicts: z.strictObject({ status: RecordStatusSchema.optional(), keyword }),
  params: z.strictObject({
    valueType: ParamValueTypeSchema.optional(),
    isPublic: z.boolean().optional(),
    keyword,
  }),
  audit_logs: z.strictObject({ action: keyword, resourceType: keyword, traceId: keyword, keyword }),
  login_logs: z.strictObject({
    eventType: LoginLogEventSchema.optional(),
    status: LoginLogStatusSchema.optional(),
    keyword,
  }),
  users: z.strictObject({
    departmentId: UuidSchema.optional(),
    status: RecordStatusSchema.optional(),
    keyword,
  }),
} satisfies Record<ExportJobType, z.ZodObject>

export const CreateExportJobInputSchema = z
  .strictObject({
    jobType: exportJobFields.jobType,
    format: ExportFileFormatSchema.default('csv').meta({
      description: '导出文件格式（csv / xlsx）',
    }),
    filters: z.record(z.string(), z.union([z.string().trim(), z.boolean()])).optional(),
  })
  .refine(
    ({ jobType, filters }) => !filters || EXPORT_FILTER_SCHEMAS[jobType].safeParse(filters).success,
    {
      path: ['filters'],
      message: '筛选字段或取值不适用于当前导出类型',
    },
  )
export type CreateExportJobInput = z.infer<typeof CreateExportJobInputSchema>

export const ExportDownloadOutputSchema = z.object({
  jobId: UuidSchema.meta({ description: '导出任务 ID' }),
  resourceId: exportJobFields.resourceId,
  filename: NonEmptyStringSchema.max(255).meta({ description: '建议下载文件名' }),
  ...presignedDownloadFields,
})
export type ExportDownloadOutput = z.infer<typeof ExportDownloadOutputSchema>
