import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  CreateImportJobInputSchema,
  DownloadImportTemplateInputSchema,
  DownloadImportTemplateOutputSchema,
  ImportJobIdInputSchema,
  ImportJobSchema,
  ListImportJobsInputSchema,
  ListImportJobsOutputSchema,
  PresignImportErrorReportOutputSchema,
  PresignImportUploadInputSchema,
  PresignImportUploadOutputSchema,
  ValidateImportSourceInputSchema,
  ValidateImportSourceOutputSchema,
} from './schema.ts'

const importCreateErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY'])

export const contract = {
  list: adminProcedure('import:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/imports',
        summary: '分页查询异步批量导入任务列表与进度',
        tags: ['数据导入'],
      }),
    )
    .input(ListImportJobsInputSchema)
    .output(ListImportJobsOutputSchema),

  getById: adminProcedure('import:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/imports/{id}',
        summary: '查询单个异步导入任务进度与结果',
        tags: ['数据导入'],
      }),
    )
    .input(ImportJobIdInputSchema)
    .output(ImportJobSchema),

  downloadTemplate: adminProcedure('import:create')
    .errors(importCreateErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/imports/template',
        summary: '下载指定业务类型的导入模板文件（csv / xlsx）',
        tags: ['数据导入'],
      }),
    )
    .input(DownloadImportTemplateInputSchema)
    .output(DownloadImportTemplateOutputSchema),

  presignUpload: adminProcedure('import:create')
    .errors(importCreateErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/imports/presign-upload',
        summary: '申请导入源文件的 S3 直传预签名地址',
        tags: ['数据导入'],
      }),
    )
    .input(PresignImportUploadInputSchema)
    .output(PresignImportUploadOutputSchema),

  validateSource: adminProcedure('import:create')
    .errors(importCreateErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/imports/validate-source',
        summary: '校验上传文件并返回可导入行数及逐行问题',
        tags: ['数据导入'],
      }),
    )
    .input(ValidateImportSourceInputSchema)
    .output(ValidateImportSourceOutputSchema),

  create: audited(
    adminProcedure('import:create')
      .errors(importCreateErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/imports',
          summary: '发起异步批量导入任务（由 Hatchet 后台解析并逐行写入）',
          tags: ['数据导入'],
          successStatus: 201,
        }),
      )
      .input(CreateImportJobInputSchema)
      .output(ImportJobSchema),
    { resource: 'import_job' },
  ),

  presignErrorReportDownload: adminProcedure('import:read')
    .errors(pickOrpcErrors(['STATE_TRANSITION_CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/imports/{id}/presign-error-report',
        summary: '为导入任务的错误报告生成短有效期私有下载预签名地址',
        tags: ['数据导入'],
      }),
    )
    .input(ImportJobIdInputSchema)
    .output(PresignImportErrorReportOutputSchema),
}
