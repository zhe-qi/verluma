import { describe, expect, it } from 'vitest'

import {
  canConfirmResourceUpload,
  evaluateClientResourceAccess,
  evaluateResourceAccess,
  evaluateResourceDownload,
  isAllowedUploadMimeType,
  isPrivateJobArtifactKey,
  resolveSafeDownloadDisposition,
  resourceUploadSourcesFor,
} from './logic.ts'

describe('resources 纯函数核心', () => {
  it('仅 uploaded 状态产出 allow 决策并计算安全处置方式，pending 返回 not_uploaded', () => {
    expect(
      evaluateResourceDownload({ status: 'uploaded', mimeType: 'application/pdf' }, 'inline'),
    ).toEqual({ kind: 'allow', disposition: 'attachment' })
    expect(
      evaluateResourceDownload({ status: 'uploaded', mimeType: 'text/html' }, 'inline'),
    ).toEqual({ kind: 'allow', disposition: 'attachment' })
    expect(
      evaluateResourceDownload({ status: 'pending', mimeType: 'image/png' }, 'inline'),
    ).toEqual({ kind: 'not_uploaded', from: 'pending', to: 'uploaded' })
  })

  it('跃迁表指出 uploaded 的唯一前置状态是 pending', () => {
    expect(resourceUploadSourcesFor('uploaded')).toEqual(['pending'])
    expect(resourceUploadSourcesFor('pending')).toEqual([])
  })

  it('MIME 白名单拦截 text/html 与 image/svg+xml 等存储型 XSS 载体', () => {
    expect(isAllowedUploadMimeType('text/html')).toBe(false)
    expect(isAllowedUploadMimeType('image/svg+xml')).toBe(false)
    expect(isAllowedUploadMimeType('application/javascript')).toBe(false)
    expect(isAllowedUploadMimeType('image/png')).toBe(true)
    expect(isAllowedUploadMimeType('application/pdf')).toBe(true)
    expect(isAllowedUploadMimeType('TEXT/CSV')).toBe(true)
  })

  it('所有直传文件均以附件下载', () => {
    expect(resolveSafeDownloadDisposition('application/pdf', 'inline')).toBe('attachment')
    expect(resolveSafeDownloadDisposition('image/webp', 'inline')).toBe('attachment')
    expect(resolveSafeDownloadDisposition('text/csv', 'inline')).toBe('attachment')
    expect(resolveSafeDownloadDisposition('text/html', 'inline')).toBe('attachment')
    expect(resolveSafeDownloadDisposition('image/png', 'attachment')).toBe('attachment')
  })

  it('准确识别异步导出/导入任务产物 objectKey 前缀', () => {
    expect(isPrivateJobArtifactKey('exports/2026/01/job.csv')).toBe(true)
    expect(isPrivateJobArtifactKey('imports/2026/01/errors.xlsx')).toBe(true)
    expect(isPrivateJobArtifactKey('uploads/2026/01/avatar.png')).toBe(false)
  })

  it('canConfirmResourceUpload 复用状态机：仅 pending 可确认上传', () => {
    expect(canConfirmResourceUpload('pending')).toBe(true)
    expect(canConfirmResourceUpload('uploaded')).toBe(false)
  })

  it('evaluateResourceAccess：普通资源交给数据范围，导出/导入产物仅发起人或超管放行', () => {
    const member = { id: 'user-1', isSuperAdmin: false }

    expect(
      evaluateResourceAccess(member, { objectKey: 'uploads/avatar.png', ownerId: 'user-2' }),
    ).toEqual({ kind: 'data_scope' })
    expect(
      evaluateResourceAccess(member, { objectKey: 'exports/job.csv', ownerId: 'user-1' }),
    ).toEqual({ kind: 'allow' })
    expect(
      evaluateResourceAccess(member, { objectKey: 'exports/job.csv', ownerId: 'user-2' }),
    ).toEqual({ kind: 'deny_private_artifact' })
    expect(
      evaluateResourceAccess(member, { objectKey: 'imports/errors.xlsx', ownerId: 'user-1' }),
    ).toEqual({ kind: 'allow' })
    expect(
      evaluateResourceAccess(member, { objectKey: 'imports/errors.xlsx', ownerId: 'user-2' }),
    ).toEqual({ kind: 'deny_private_artifact' })
    expect(
      evaluateResourceAccess(
        { id: 'admin-1', isSuperAdmin: true },
        { objectKey: 'imports/errors.xlsx', ownerId: 'user-2' },
      ),
    ).toEqual({ kind: 'allow' })
  })

  it('内部导入凭证在两端均禁止通用资源访问，包括超管及凭证所有人', () => {
    const admin = { id: 'user-1', isSuperAdmin: true }
    const ticket = {
      objectKey: 'imports/sources/file',
      ownerId: admin.id,
      visibility: 'private' as const,
    }
    expect(evaluateResourceAccess(admin, ticket)).toEqual({ kind: 'deny_resource' })
    expect(evaluateClientResourceAccess(admin, ticket, 'confirm')).toEqual({
      kind: 'deny_resource',
    })
    expect(evaluateClientResourceAccess(admin, ticket, 'download')).toEqual({
      kind: 'deny_resource',
    })
  })

  it('客户端的公开下载规则不适用于他人的任务产物或上传确认', () => {
    const admin = { id: 'user-1', isSuperAdmin: true }
    const target = {
      objectKey: 'imports/reports/report',
      ownerId: 'user-2',
      visibility: 'public' as const,
    }
    expect(evaluateClientResourceAccess(admin, target, 'download')).toEqual({
      kind: 'deny_private_artifact',
    })
    expect(
      evaluateClientResourceAccess(admin, { ...target, objectKey: 'uploads/file' }, 'confirm'),
    ).toEqual({ kind: 'deny_resource' })
  })
})
