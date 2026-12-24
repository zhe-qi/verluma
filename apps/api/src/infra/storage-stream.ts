import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import { eq, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { appError, isAppErrorLike, type AppError } from '#shared/errors'
import { storageMultipartUploads } from '@verluma/db/schema'

import { DbService, assertOutsideTransaction } from './db.layer.ts'
import {
  assertSafeObjectKey,
  normalizeObjectEtag,
  objectVersionConflict,
} from './storage-object.ts'

type Sink = (chunk: Uint8Array, signal: AbortSignal) => Promise<void>
interface ObjectIdentity {
  readonly objectKey: string
  readonly sizeBytes: number
  readonly etag: string | null
  readonly versionId: string | null
  readonly checksumSha256: string
}
export interface StorageStreams {
  readonly abortMultipart: (objectKey: string, uploadId: string) => Effect.Effect<void, AppError>
  readonly downloadTo: (
    request: Omit<ObjectIdentity, 'checksumSha256'> & { maxBytes: number; write: Sink },
  ) => Effect.Effect<string, AppError>
  readonly stage: (request: {
    objectKey: string
    mimeType: string
    maxBytes: number
    produce: (write: Sink, signal: AbortSignal) => Promise<void>
  }) => Effect.Effect<ObjectIdentity, AppError, DbService>
}

// Fiber 中断通知 SDK 后，等待生产者释放迭代器并完成分段补偿。
export function storageOperation<T>(operation: (signal: AbortSignal) => Promise<T>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => ({ pending: undefined as Promise<T> | undefined })),
    (state) =>
      Effect.tryPromise({
        try: (signal) => (state.pending = operation(signal)),
        catch: (error) => {
          if (isAppErrorLike(error)) {
            return error as AppError
          }
          const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
            ?.httpStatusCode
          return status === 412 || status === 404
            ? objectVersionConflict()
            : appError('INTERNAL_SERVER_ERROR', undefined, { why: '对象存储流式传输失败' })
        },
      }),
    (state) =>
      Effect.promise(async () => {
        await state.pending?.then(
          () => undefined,
          () => undefined,
        )
      }),
  )
}

const PART_SIZE = 5 * 1024 * 1024
const tooLarge = () => appError('UNPROCESSABLE_ENTITY', { reason: '文件超过存储预算' })

export function storageStreams(client: S3Client, Bucket: string): StorageStreams {
  return {
    abortMultipart: (objectKey, uploadId) =>
      Effect.gen(function* () {
        yield* assertOutsideTransaction('S3.abortMultipart')
        yield* assertSafeObjectKey(objectKey)
        yield* storageOperation(async (signal) => {
          try {
            await client.send(
              new AbortMultipartUploadCommand({ Bucket, Key: objectKey, UploadId: uploadId }),
              { abortSignal: signal },
            )
          } catch (error) {
            if (!(error instanceof Error && error.name === 'NoSuchUpload')) {
              throw error
            }
          }
        })
      }),
    downloadTo: (req) =>
      Effect.gen(function* () {
        yield* assertOutsideTransaction('S3.downloadTo')
        yield* assertSafeObjectKey(req.objectKey)
        if (!req.versionId && !req.etag) {
          return yield* objectVersionConflict()
        }
        if (
          !Number.isSafeInteger(req.maxBytes) ||
          req.sizeBytes <= 0 ||
          req.sizeBytes > req.maxBytes
        ) {
          return yield* tooLarge()
        }
        return yield* storageOperation(async (signal) => {
          const response = await client.send(
            new GetObjectCommand({
              Bucket,
              Key: req.objectKey,
              VersionId: req.versionId ?? undefined,
              ...(req.etag ? { IfMatch: '"' + normalizeObjectEtag(req.etag) + '"' } : {}),
            }),
            { abortSignal: signal },
          )
          const body = response.Body
          if (!(body instanceof Readable)) {
            throw objectVersionConflict()
          }
          const stop = () => {
            body.destroy()
          }
          signal.addEventListener('abort', stop, { once: true })
          try {
            signal.throwIfAborted()
            if (
              response.ContentLength !== req.sizeBytes ||
              (req.versionId && response.VersionId !== req.versionId) ||
              (req.etag &&
                normalizeObjectEtag(response.ETag ?? '') !== normalizeObjectEtag(req.etag))
            ) {
              throw objectVersionConflict()
            }
            const hash = createHash('sha256')
            let size = 0
            for await (const chunk of body) {
              signal.throwIfAborted()
              if (!(chunk instanceof Uint8Array) || (size += chunk.byteLength) > req.sizeBytes) {
                throw objectVersionConflict()
              }
              hash.update(chunk)
              await req.write(chunk, signal)
            }
            signal.throwIfAborted()
            if (size !== req.sizeBytes) {
              throw objectVersionConflict()
            }
            return hash.digest('hex')
          } finally {
            signal.removeEventListener('abort', stop)
            stop()
          }
        })
      }),
    stage: (req) =>
      Effect.gen(function* () {
        yield* assertOutsideTransaction('S3.stage')
        const db = yield* DbService
        yield* assertSafeObjectKey(req.objectKey)
        if (
          !Number.isSafeInteger(req.maxBytes) ||
          req.maxBytes <= 0 ||
          req.maxBytes > 10000 * PART_SIZE
        ) {
          return yield* tooLarge()
        }
        return yield* storageOperation(async (signal) => {
          const target = { Bucket, Key: req.objectKey }
          const options = { abortSignal: signal }
          const hash = createHash('sha256')
          const parts: { ETag: string; PartNumber: number }[] = []
          let uploadId: string | undefined
          let journalId: string | undefined
          const buffer = Buffer.allocUnsafe(Math.min(PART_SIZE, req.maxBytes))
          let used = 0
          let sizeBytes = 0
          // 只有一段在途。SDK 重试复用同一块内存，确认之后才允许填充下一段。
          const interrupted = new AbortController()
          let inFlight: Promise<void> | undefined
          async function flush(abortSignal: AbortSignal) {
            abortSignal.throwIfAborted()
            if (!uploadId) {
              const created = await client.send(
                new CreateMultipartUploadCommand({ ...target, ContentType: req.mimeType }),
                { abortSignal },
              )
              uploadId = created.UploadId
              if (!uploadId) {
                throw new Error('缺少分段上传标识')
              }
              // 最大单次执行 24 小时，额外留一小时给中断及接管。登记完成前禁止发出第一段。
              const id = uploadId
              const [entry] = await Effect.runPromise(
                db.use((d) =>
                  d
                    .insert(storageMultipartUploads)
                    .values({
                      objectKey: req.objectKey,
                      uploadId: id,
                      nextRetryAt: sql`now()+interval '25 hours'`,
                    })
                    .returning({ id: storageMultipartUploads.id }),
                ),
              )
              if (!entry) {
                throw new Error('分段上传登记失败')
              }
              journalId = entry.id
            }
            abortSignal.throwIfAborted()
            const PartNumber = parts.length + 1
            const { ETag } = await client.send(
              new UploadPartCommand({
                ...target,
                UploadId: uploadId,
                PartNumber,
                Body: buffer.subarray(0, used),
                ContentLength: used,
              }),
              { abortSignal },
            )
            if (!ETag) {
              throw new Error('缺少分段摘要')
            }
            parts.push({ ETag, PartNumber })
            used = 0
          }
          try {
            const accept = async (chunk: Uint8Array, producer: AbortSignal) => {
              const active = AbortSignal.any([producer, signal, interrupted.signal])
              active.throwIfAborted()
              sizeBytes += chunk.byteLength
              if (sizeBytes > req.maxBytes) {
                throw tooLarge()
              }
              hash.update(chunk)
              for (let start = 0; start < chunk.byteLength;) {
                if (used === buffer.length) {
                  // oxlint-disable-next-line no-await-in-loop -- 同一上传只保留一个在途分段
                  await flush(active)
                  active.throwIfAborted()
                }
                const n = Math.min(buffer.length - used, chunk.byteLength - start)
                buffer.set(chunk.subarray(start, start + n), used)
                used += n
                start += n
              }
            }
            await req.produce((chunk, producer) => {
              if (inFlight) {
                throw new Error('文件写入未等待上一块确认')
              }
              inFlight = accept(chunk, producer).finally(() => {
                inFlight = undefined
              })
              return inFlight
            }, signal)
            if (inFlight) {
              await inFlight
            }
            signal.throwIfAborted()
            if (sizeBytes === 0) {
              throw new Error('不能上传空文件')
            }
            const checksumSha256 = hash.digest('hex')
            if (uploadId && used) {
              await flush(signal)
            }
            const result = uploadId
              ? await client.send(
                  new CompleteMultipartUploadCommand({
                    ...target,
                    UploadId: uploadId,
                    MultipartUpload: { Parts: parts },
                    IfNoneMatch: '*',
                  }),
                  options,
                )
              : await client.send(
                  new PutObjectCommand({
                    ...target,
                    ContentType: req.mimeType,
                    ContentLength: used,
                    Body: buffer.subarray(0, used),
                    IfNoneMatch: '*',
                    ChecksumSHA256: Buffer.from(checksumSha256, 'hex').toString('base64'),
                  }),
                  options,
                )
            uploadId = undefined
            if (!result.ETag && (!result.VersionId || result.VersionId === 'null')) {
              throw objectVersionConflict()
            }
            return {
              objectKey: req.objectKey,
              sizeBytes,
              checksumSha256,
              etag: result.ETag ? normalizeObjectEtag(result.ETag) : null,
              versionId: result.VersionId && result.VersionId !== 'null' ? result.VersionId : null,
            }
          } finally {
            interrupted.abort()
            await inFlight?.then(
              () => undefined,
              () => undefined,
            )
            buffer.fill(0)
            if (uploadId) {
              // 中止失败不得覆盖生产者的原始错误和可重试性，也不能移除恢复记录。
              const aborted = await client
                .send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId }), {
                  abortSignal: AbortSignal.timeout(10000),
                })
                .then(
                  () => true,
                  () => false,
                )
              if (!aborted) {
                await Effect.runPromise(Effect.logWarning('分段上传中止失败，保留恢复记录等待巡检'))
                journalId = undefined
              }
            }
            if (journalId) {
              const id = journalId
              // 完成或中止已确认。记录清理失败时仍可由巡检幂等收尾。
              await Effect.runPromise(
                db
                  .use((d) =>
                    d.delete(storageMultipartUploads).where(eq(storageMultipartUploads.id, id)),
                  )
                  .pipe(Effect.catch(() => Effect.logWarning('分段收尾待巡检'))),
              )
            }
          }
        })
      }),
  }
}
