import { createHash, randomUUID } from 'node:crypto'

import { Clock, Effect, Layer } from 'effect'

import { storageOperation } from '#infra/storage-stream'
import {
  DEFAULT_DOWNLOAD_TTL_SECONDS,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_UPLOAD_TTL_SECONDS,
  StorageService,
  assertSafeObjectKey,
  buildRandomObjectKey,
  createStorageObjectKey,
  encodeChecksumSha256,
  normalizeObjectEtag,
  objectVersionConflict,
  resolveValidatedTtl,
  type StoredObjectHead,
} from '#infra/storage.layer'
import { appError } from '#shared/errors'

/** 对称测试 Stub Layer：生成确定性签名 URL 并模拟对象元信息与删除 */
export function storageLayerStub(
  baseUrl = 'https://storage.verluma.local',
  options?: {
    readonly versioned?: boolean
    readonly shouldFailDelete?: (key: string) => boolean
  },
) {
  const objects = new Map<string, StoredObjectHead & { readonly body?: Uint8Array }>()
  const versions = new Map<string, Map<string, StoredObjectHead & { readonly body: Uint8Array }>>()
  return Layer.succeed(
    StorageService,
    StorageService.of({
      abortMultipart: () => Effect.void,
      downloadTo: (req) =>
        Effect.gen(function* () {
          yield* assertSafeObjectKey(req.objectKey)
          const stored = req.versionId
            ? versions.get(req.objectKey)?.get(req.versionId)
            : objects.get(req.objectKey)
          const body = stored?.body
          if (
            !body ||
            (!req.etag && !req.versionId) ||
            body.byteLength !== req.sizeBytes ||
            req.sizeBytes > req.maxBytes ||
            (req.etag && normalizeObjectEtag(req.etag) !== stored.etag)
          ) {
            return yield* objectVersionConflict()
          }
          yield* storageOperation((signal) => req.write(body, signal))
          return createHash('sha256').update(body).digest('hex')
        }),
      stage: (req) =>
        Effect.gen(function* () {
          yield* assertSafeObjectKey(req.objectKey)
          const chunks: Buffer[] = []
          let size = 0
          yield* storageOperation((signal) =>
            req.produce(async (chunk) => {
              if ((size += chunk.byteLength) > req.maxBytes) {
                throw appError('UNPROCESSABLE_ENTITY', { reason: '文件超过存储预算' })
              }
              chunks.push(Buffer.from(chunk))
            }, signal),
          )
          if (objects.has(req.objectKey)) {
            return yield* objectVersionConflict()
          }
          const body = Buffer.concat(chunks)
          const checksumSha256 = createHash('sha256').update(body).digest('hex')
          const versionId = options?.versioned === false ? null : randomUUID()
          const stored = {
            contentLength: size,
            contentType: req.mimeType,
            checksumSha256,
            etag: checksumSha256,
            versionId,
            body,
          }
          objects.set(req.objectKey, stored)
          if (versionId) {
            versions.set(req.objectKey, new Map([[versionId, stored]]))
          }
          return {
            objectKey: req.objectKey,
            sizeBytes: size,
            checksumSha256,
            etag: checksumSha256,
            versionId,
          }
        }),
      presignUpload: (req) =>
        Effect.gen(function* () {
          const maxSizeBytes = req.maxSizeBytes ?? DEFAULT_MAX_UPLOAD_BYTES
          if (
            !Number.isSafeInteger(req.sizeBytes) ||
            req.sizeBytes <= 0 ||
            req.sizeBytes > maxSizeBytes
          ) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: `文件大小超出允许范围（1B - ${maxSizeBytes}B）`,
            })
          }
          const ttl = yield* resolveValidatedTtl(req.expiresInSeconds, DEFAULT_UPLOAD_TTL_SECONDS)
          const nowMs = yield* Clock.currentTimeMillis
          const objectKey = buildRandomObjectKey(nowMs, req.prefix ?? 'uploads')
          const checksumHeader = yield* encodeChecksumSha256(req.checksumSha256)
          // Stub 态预登记已就绪对象，便于无外部 MinIO 的集成测试验证 confirmUpload 闭环
          objects.set(objectKey, {
            contentLength: req.sizeBytes,
            contentType: req.mimeType,
            etag: `stub-etag-${objectKey.slice(-8)}`,
            checksumSha256: req.checksumSha256 ?? null,
          })
          return {
            objectKey,
            uploadUrl: `${baseUrl}/${objectKey}?X-Stub-Sign=upload`,
            method: 'PUT' as const,
            headers: {
              'content-type': req.mimeType,
              'content-length': String(req.sizeBytes),
              'if-none-match': '*',
              ...(checksumHeader ? { 'x-amz-checksum-sha256': checksumHeader } : {}),
            },
            minSizeBytes: 1,
            maxSizeBytes,
            expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
          }
        }),

      putObject: (req) =>
        Effect.gen(function* () {
          const objectKey =
            req.objectKey ?? (yield* createStorageObjectKey(req.prefix ?? 'objects'))
          yield* assertSafeObjectKey(objectKey)
          const body = Buffer.from(req.body)
          const checksumSha256 = createHash('sha256').update(body).digest('hex')
          const etag = checksumSha256
          const versionId = options?.versioned === false ? null : randomUUID()
          const stored = {
            contentLength: body.byteLength,
            contentType: req.mimeType,
            etag,
            versionId,
            checksumSha256,
            body,
          }
          objects.set(objectKey, stored)
          if (versionId) {
            const objectVersions = versions.get(objectKey) ?? new Map()
            objectVersions.set(versionId, stored)
            versions.set(objectKey, objectVersions)
          }
          return { objectKey, sizeBytes: body.byteLength, etag, versionId }
        }),

      headObject: (objectKey) =>
        Effect.gen(function* () {
          yield* assertSafeObjectKey(objectKey)
          const stored = objects.get(objectKey)
          if (!stored) {
            return null
          }
          const { body: _, ...head } = stored
          return head
        }),

      getObject: (objectKey, getOptions) =>
        Effect.gen(function* () {
          yield* assertSafeObjectKey(objectKey)
          const expectedVersionId = getOptions?.expectedVersionId
          const expectedEtag = getOptions?.expectedEtag
          const object = expectedVersionId
            ? versions.get(objectKey)?.get(expectedVersionId)
            : objects.get(objectKey)
          if (
            (expectedVersionId && !object) ||
            (expectedEtag && object?.etag !== normalizeObjectEtag(expectedEtag))
          ) {
            return yield* objectVersionConflict()
          }
          const body = object?.body ?? null
          const maxBytes = getOptions?.maxBytes
          if (body && maxBytes !== undefined && body.byteLength > maxBytes) {
            return yield* appError('UNPROCESSABLE_ENTITY', {
              reason: `对象大小 ${body.byteLength} 字节超过允许读取的上限 ${maxBytes} 字节`,
            })
          }
          return body
        }),

      presignDownload: (req) =>
        Effect.gen(function* () {
          yield* assertSafeObjectKey(req.objectKey)
          const ttl = yield* resolveValidatedTtl(req.expiresInSeconds, DEFAULT_DOWNLOAD_TTL_SECONDS)
          const nowMs = yield* Clock.currentTimeMillis
          return {
            downloadUrl: `${baseUrl}/${req.objectKey}?X-Stub-Sign=download${req.versionId ? `&versionId=${encodeURIComponent(req.versionId)}` : ''}`,
            expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
          }
        }),

      deleteObject: (objectKey, deleteOptions) =>
        Effect.gen(function* () {
          yield* assertSafeObjectKey(objectKey)
          if (options?.shouldFailDelete?.(objectKey)) {
            return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
              why: '模拟删除对象失败',
            })
          }
          objects.delete(objectKey)
          if (deleteOptions?.purgeVersions) {
            versions.delete(objectKey)
          }
        }),
    }),
  )
}
