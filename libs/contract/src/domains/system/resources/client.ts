import { pickOrpcErrors } from '#core/errors'
import { clientProcedure, contractRoute } from '#core/meta'

import {
  ConfirmUploadInputSchema,
  PresignDownloadInputSchema,
  PresignDownloadOutputSchema,
  PresignUploadInputSchema,
  PresignUploadOutputSchema,
  ResourceSchema,
} from './schema.ts'

const clientResourcePresignErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY'])
const clientResourceConfirmErrors = pickOrpcErrors([
  'STATE_TRANSITION_CONFLICT',
  'UNPROCESSABLE_ENTITY',
])
const clientResourceDownloadErrors = pickOrpcErrors(['STATE_TRANSITION_CONFLICT'])

export const clientResourcesContract = {
  presignUpload: clientProcedure('resource:write')
    .errors(clientResourcePresignErrors)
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

  confirmUpload: clientProcedure('resource:write')
    .errors(clientResourceConfirmErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/resources/{id}/confirm',
        summary: '确认文件直传完成并激活资源记录',
        tags: ['文件资源'],
      }),
    )
    .input(ConfirmUploadInputSchema)
    .output(ResourceSchema),

  presignDownload: clientProcedure('resource:read')
    .errors(clientResourceDownloadErrors)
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
}
