import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { RESOURCE_UPLOAD_STATUSES } from '@verluma/contract'

import {
  evaluateResourceAccess,
  evaluateResourceDownload,
  isAllowedUploadMimeType,
  resolveSafeDownloadDisposition,
  toResource,
} from './logic.ts'

const UPLOAD_STATUSES = RESOURCE_UPLOAD_STATUSES

const DANGEROUS_MIME = [
  'text/html',
  'image/svg+xml',
  'application/javascript',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
] as const

const ASCII_MIME = fc.stringMatching(/^[A-Za-z0-9+./;-]{0,40}$/)

const instantArb = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const resourceRowArb = fc.record({
  id: fc.uuid(),
  objectKey: fc.string(),
  originalName: fc.string(),
  mimeType: fc.string(),
  sizeBytes: fc.nat(),
  visibility: fc.constantFrom('private', 'public'),
  status: fc.constantFrom(...UPLOAD_STATUSES),
  checksumSha256: fc.option(fc.stringMatching(/^[0-9a-f]{64}$/), { nil: null }),
  createdAt: instantArb,
  updatedAt: instantArb,
})

describe('resources logic（property-based）', () => {
  it('MIME 白名单判定对大小写与首尾空白不敏感', async () => {
    await fc.assert(
      fc.property(ASCII_MIME, (mimeType) => {
        expect(isAllowedUploadMimeType(`  ${mimeType.toUpperCase()}\t`)).toBe(
          isAllowedUploadMimeType(mimeType),
        )
        expect(isAllowedUploadMimeType(mimeType.trim().toLowerCase())).toBe(
          isAllowedUploadMimeType(mimeType),
        )
      }),
    )
  })

  it('存储型 XSS / 脚本载体无论如何变形都不在上传白名单内', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...DANGEROUS_MIME),
        fc.constantFrom('', ' ', '  ', '\t'),
        (mimeType, padding) => {
          expect(isAllowedUploadMimeType(`${padding}${mimeType}${padding}`)).toBe(false)
          expect(isAllowedUploadMimeType(`${padding}${mimeType.toUpperCase()}${padding}`)).toBe(
            false,
          )
        },
      ),
    )
  })

  it('所有声明的 MIME 和下载请求均使用附件下载', async () => {
    await fc.assert(
      fc.property(ASCII_MIME, fc.constantFrom('inline', 'attachment'), (mimeType, requested) => {
        expect(resolveSafeDownloadDisposition(mimeType, requested)).toBe('attachment')
      }),
    )
  })

  it('非超管仅能访问自己名下的私有任务产物，其余一律拒绝', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('export_artifact', 'import_error_report'),
        fc.constantFrom('user-a', 'user-b'),
        fc.boolean(),
        (purpose, ownerId, isSuperAdmin) => {
          const decision = evaluateResourceAccess(
            { id: 'user-a', isSuperAdmin },
            { purpose, ownerId },
            true,
          )
          const allowed = isSuperAdmin || ownerId === 'user-a'
          expect(decision).toEqual(allowed ? { kind: 'allow' } : { kind: 'deny_private_artifact' })
        },
      ),
    )
  })

  it('仅 uploaded 可下载；allow 分支的处置方式与安全策略完全一致', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...UPLOAD_STATUSES),
        ASCII_MIME,
        fc.constantFrom('inline', 'attachment'),
        (status, mimeType, requested) => {
          const expected =
            status === 'uploaded'
              ? ({
                  kind: 'allow',
                  disposition: 'attachment',
                } as const)
              : ({ kind: 'not_uploaded', from: 'pending', to: 'uploaded' } as const)
          expect(evaluateResourceDownload({ status, mimeType }, requested)).toEqual(expected)
        },
      ),
    )
  })

  it('toResource 将 Temporal 统一转 ISO 8601 且字段直通', async () => {
    await fc.assert(
      fc.property(resourceRowArb, (row) => {
        const resource = toResource(row)
        expect(resource.id).toBe(row.id)
        expect(resource.objectKey).toBe(row.objectKey)
        expect(resource.mimeType).toBe(row.mimeType)
        expect(resource.sizeBytes).toBe(row.sizeBytes)
        expect(resource.status).toBe(row.status)
        expect(resource.checksumSha256).toBe(row.checksumSha256)
        expect(resource.createdAt).toBe(row.createdAt.toString())
        expect(resource.updatedAt).toBe(row.updatedAt.toString())
      }),
    )
  })
})
