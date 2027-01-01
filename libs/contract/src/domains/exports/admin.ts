import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  ExportFormatsOutputSchema,
  CreateExportJobInputSchema,
  CreateUsersExportInputSchema,
  ExportDownloadOutputSchema,
  ExportJobIdInputSchema,
  ExportJobSchema,
  ListExportJobsInputSchema,
  ListExportJobsOutputSchema,
} from './schema.ts'

export const contract = {
  formats: adminProcedure('export:create')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/exports/formats',
        summary: '查询当前可用的导出格式',
        tags: ['数据导出'],
      }),
    )
    .output(ExportFormatsOutputSchema),

  list: adminProcedure('export:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/exports',
        summary: '分页查询异步表格 导出任务列表',
        tags: ['数据导出'],
      }),
    )
    .input(ListExportJobsInputSchema)
    .output(ListExportJobsOutputSchema),

  getById: adminProcedure('export:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/exports/{id}',
        summary: '查询单个异步导出任务进度与结果',
        tags: ['数据导出'],
      }),
    )
    .input(ExportJobIdInputSchema)
    .output(ExportJobSchema),

  create: audited(
    adminProcedure('export:create')
      .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/exports',
          summary: '发起异步表格 导出任务（由 Hatchet 后台生成并写入私有 S3）',
          tags: ['数据导出'],
          successStatus: 202,
        }),
      )
      .input(CreateExportJobInputSchema)
      .output(ExportJobSchema),
    { resource: 'export_job' },
  ),

  createUsers: audited(
    adminProcedure('export:create')
      .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/exports/users',
          summary: '按用户列表的筛选和字段发起跨页导出',
          tags: ['数据导出'],
          successStatus: 202,
        }),
      )
      .input(CreateUsersExportInputSchema)
      .output(ExportJobSchema),
    { resource: 'export_job', action: 'export:create' },
  ),

  cancel: audited(
    adminProcedure('export:create')
      .errors(pickOrpcErrors(['STATE_TRANSITION_CONFLICT']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/exports/{id}/cancel',
          summary: '取消未发布的导出任务',
          tags: ['数据导出'],
        }),
      )
      .input(ExportJobIdInputSchema)
      .output(ExportJobSchema),
    { resource: 'export_job', action: 'export:cancel' },
  ),
  presignDownload: adminProcedure('export:read')
    .errors(pickOrpcErrors(['STATE_TRANSITION_CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/exports/{id}/presign-download',
        summary: '为已完成的导出任务生成短有效期私有下载预签名地址',
        tags: ['数据导出'],
      }),
    )
    .input(ExportJobIdInputSchema)
    .output(ExportDownloadOutputSchema),
}
