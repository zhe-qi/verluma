import { describe, expect, it } from 'vitest'

import { RESOURCE_UPLOAD_STATUSES, type ResourcePurpose } from '@verluma/contract/enums'

import {
  canConfirmResourceUpload,
  evaluateClientResourceAccess,
  evaluateResourceAccess,
  evaluateResourceDownload,
  isAllowedUploadMimeType,
  parseUploadMaxBytes,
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
    const sources = { pending: [], uploaded: ['pending'] } as const
    for (const target of RESOURCE_UPLOAD_STATUSES) {
      expect(resourceUploadSourcesFor(target)).toEqual(sources[target])
    }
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

  it('拒绝未知用途的资源', () => {
    const actor = { id: 'user-1', isSuperAdmin: true }
    const target = {
      purpose: 'future-purpose' as ResourcePurpose,
      ownerId: actor.id,
      visibility: 'public' as const,
    }
    expect(evaluateResourceAccess(actor, target, false)).toEqual({ kind: 'deny_resource' })
    expect(evaluateClientResourceAccess(actor, target, 'download', false)).toEqual({
      kind: 'deny_resource',
    })
  })

  it('canConfirmResourceUpload 复用状态机：仅 pending 可确认上传', () => {
    expect(canConfirmResourceUpload('pending')).toBe(true)
    expect(canConfirmResourceUpload('uploaded')).toBe(false)
  })

  it('evaluateResourceAccess：普通资源交给数据范围，导出/导入产物仅发起人或超管放行', () => {
    const member = { id: 'user-1', isSuperAdmin: false }

    expect(
      evaluateResourceAccess(member, { purpose: 'general', ownerId: 'user-2' }, false),
    ).toEqual({
      kind: 'data_scope',
    })
    expect(
      evaluateResourceAccess(member, { purpose: 'export_artifact', ownerId: 'user-1' }, true),
    ).toEqual({ kind: 'allow' })
    expect(
      evaluateResourceAccess(member, { purpose: 'export_artifact', ownerId: 'user-2' }, true),
    ).toEqual({ kind: 'deny_private_artifact' })
    expect(
      evaluateResourceAccess(member, { purpose: 'import_error_report', ownerId: 'user-1' }, true),
    ).toEqual({ kind: 'allow' })
    expect(
      evaluateResourceAccess(member, { purpose: 'import_error_report', ownerId: 'user-2' }, true),
    ).toEqual({ kind: 'deny_private_artifact' })
    expect(
      evaluateResourceAccess(
        { id: 'admin-1', isSuperAdmin: true },
        { purpose: 'import_error_report', ownerId: 'user-2' },
        true,
      ),
    ).toEqual({ kind: 'allow' })
  })

  it('内部导入凭证在两端均禁止通用资源访问，包括超管及凭证所有人', () => {
    const admin = { id: 'user-1', isSuperAdmin: true }
    const ticket = {
      purpose: 'import_source' as const,
      ownerId: admin.id,
      visibility: 'private' as const,
    }
    expect(evaluateResourceAccess(admin, ticket, false)).toEqual({ kind: 'deny_resource' })
    expect(evaluateClientResourceAccess(admin, ticket, 'confirm', false)).toEqual({
      kind: 'deny_resource',
    })
    expect(evaluateClientResourceAccess(admin, ticket, 'download', false)).toEqual({
      kind: 'deny_resource',
    })
  })

  it('客户端的公开下载规则不适用于他人的任务产物或上传确认', () => {
    const admin = { id: 'user-1', isSuperAdmin: true }
    const target = {
      purpose: 'import_error_report' as const,
      ownerId: 'user-2',
      visibility: 'public' as const,
    }
    expect(evaluateClientResourceAccess(admin, target, 'download', true)).toEqual({
      kind: 'deny_private_artifact',
    })
    expect(
      evaluateClientResourceAccess(admin, { ...target, purpose: 'general' }, 'confirm', false),
    ).toEqual({ kind: 'deny_resource' })
  })

  it('parseUploadMaxBytes 解析合法正整数 MB，缺失时回退 20 MiB，已有非法配置时返回 null 触发 fail-closed', () => {
    const mib = 1024 * 1024
    expect(parseUploadMaxBytes(undefined)).toBe(20 * mib)
    expect(parseUploadMaxBytes({ value: '1', valueType: 'number' })).toBe(1 * mib)
    expect(parseUploadMaxBytes({ value: '2', valueType: 'number' })).toBe(2 * mib)
    expect(parseUploadMaxBytes({ value: ' 40 ', valueType: 'number' })).toBe(40 * mib)
    expect(parseUploadMaxBytes({ value: '1024', valueType: 'number' })).toBe(1024 * mib)
    expect(parseUploadMaxBytes({ value: '20', valueType: 'string' })).toBeNull()

    for (const invalid of [
      '',
      '   ',
      '0',
      '-5',
      '1.5',
      '1e2',
      '0x10',
      '1025',
      '99999999999999999999',
      '20MB',
      'abc',
    ]) {
      expect(parseUploadMaxBytes({ value: invalid, valueType: 'number' })).toBeNull()
    }
  })
})
