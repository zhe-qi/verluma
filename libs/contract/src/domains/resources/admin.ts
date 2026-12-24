import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  AdminConfirmUploadOutputSchema,
  ConfirmUploadInputSchema,
  ListResourcesInputSchema,
  ListResourcesOutputSchema,
  PresignDownloadInputSchema,
  PresignDownloadOutputSchema,
  PresignUploadInputSchema,
  PresignUploadOutputSchema,
  ResourceIdInputSchema,
  ResourceSchema,
} from './schema.ts'

const resourcePresignErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY'])
const resourceConfirmErrors = pickOrpcErrors(['STATE_TRANSITION_CONFLICT', 'UNPROCESSABLE_ENTITY'])
const resourceDownloadErrors = pickOrpcErrors(['STATE_TRANSITION_CONFLICT'])
const resourceRemoveErrors = pickOrpcErrors(['DEPENDENCY_IN_USE'])

export const contract = {
  list: adminProcedure('resource:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/resources',
        summary: '分页查询对象存储文件资源列表',
        tags: ['文件资源'],
      }),
    )
    .input(ListResourcesInputSchema)
    .output(ListResourcesOutputSchema),

  getById: adminProcedure('resource:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/resources/{id}',
        summary: '按 ID 获取文件资源详情',
        tags: ['文件资源'],
      }),
    )
    .input(ResourceIdInputSchema)
    .output(ResourceSchema),

  presignUpload: adminProcedure('resource:write')
    .errors(resourcePresignErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/resources/presign-upload',
        summary: '申请短有效期 S3 直传预签名地址',
        tags: ['文件资源'],
        successStatus: 201,
      }),
    )
    .input(PresignUploadInputSchema)
    .output(PresignUploadOutputSchema),

  confirmUpload: adminProcedure('resource:write')
    .errors(resourceConfirmErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/resources/{id}/confirm',
        summary: '确认文件直传完成，资源不可读时仅返回 ID',
        tags: ['文件资源'],
      }),
    )
    .input(ConfirmUploadInputSchema)
    .output(AdminConfirmUploadOutputSchema),

  presignDownload: adminProcedure('resource:read')
    .errors(resourceDownloadErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/resources/{id}/presign-download',
        summary: '申请短有效期 S3 私有下载预签名地址',
        tags: ['文件资源'],
      }),
    )
    .input(PresignDownloadInputSchema)
    .output(PresignDownloadOutputSchema),

  remove: audited(
    adminProcedure('resource:write')
      .errors(resourceRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/resources/{id}',
          summary: '删除文件资源记录及对应存储对象',
          tags: ['文件资源'],
        }),
      )
      .input(ResourceIdInputSchema)
      .output(DeleteResultSchema),
  ),
}
