import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  ImportFormatsOutputSchema,
  ConfirmImportInputSchema,
  DownloadImportTemplateInputSchema,
  DownloadImportTemplateOutputSchema,
  ImportJobIdInputSchema,
  ImportJobSchema,
  ListImportJobsInputSchema,
  ListImportJobsOutputSchema,
  PresignImportErrorReportOutputSchema,
  PresignImportUploadInputSchema,
  PresignImportUploadOutputSchema,
  PreflightImportInputSchema,
  ListImportIssuesInputSchema,
  ListImportIssuesOutputSchema,
} from './schema.ts'

const importCreateErrors = pickOrpcErrors([
  'UNPROCESSABLE_ENTITY',
  'CONFLICT',
  'STATE_TRANSITION_CONFLICT',
])

export const contract = {
  formats: adminProcedure('import:create')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/imports/formats',
        summary: '查询当前可用的导入格式',
        tags: ['数据导入'],
      }),
    )
    .output(ImportFormatsOutputSchema),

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

  issues: adminProcedure('import:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/imports/{id}/issues',
        summary: '分页查询已发布的导入问题与物理位置',
        tags: ['数据导入'],
      }),
    )
    .input(ListImportIssuesInputSchema)
    .output(ListImportIssuesOutputSchema),

  preflight: audited(
    adminProcedure('import:create')
      .errors(importCreateErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/imports/preflight',
          summary: '认领上传凭证并提交异步预检，通过任务查询结果',
          tags: ['数据导入'],
          successStatus: 202,
        }),
      )
      .input(PreflightImportInputSchema)
      .output(ImportJobSchema),
    { resource: 'import_job' },
  ),

  confirm: audited(
    adminProcedure('import:create')
      .errors(importCreateErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/imports/{id}/confirm',
          summary: '确认指定预检版本的全部通过记录并入队',
          tags: ['数据导入'],
          successStatus: 202,
        }),
      )
      .input(ConfirmImportInputSchema)
      .output(ImportJobSchema),
    { resource: 'import_job' },
  ),

  cancel: audited(
    adminProcedure('import:create')
      .errors(importCreateErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/imports/{id}/cancel',
          summary: '取消尚未完成的导入，保留已提交行和问题',
          tags: ['数据导入'],
        }),
      )
      .input(ImportJobIdInputSchema)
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
