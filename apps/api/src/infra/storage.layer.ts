import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { create as createContentDisposition } from 'content-disposition'
import { Clock, Context, Effect, Layer } from 'effect'

import { appError, type AppError } from '#shared/errors'
import { type ResourceDownloadDisposition } from '@verluma/contract/enums'

import { type AppEnv } from './env.ts'

type StorageKeyPrefix =
  | 'uploads'
  | 'avatars'
  | 'exports'
  | 'exports/scoped'
  | 'imports'
  | 'imports/sources'
  | 'imports/reports'
  | 'archives'
  | 'archives/audit-logs'
  | 'archives/login-logs'

interface PresignUploadRequest {
  readonly mimeType: string
  readonly sizeBytes: number
  readonly maxSizeBytes?: number
  readonly expiresInSeconds?: number
  readonly prefix?: StorageKeyPrefix
}

interface PresignUploadResult {
  readonly objectKey: string
  readonly uploadUrl: string
  readonly method: 'PUT'
  readonly headers: Readonly<Record<string, string>>
  readonly minSizeBytes: number
  readonly maxSizeBytes: number
  readonly expiresAt: string
}

interface PresignDownloadRequest {
  readonly objectKey: string
  readonly filename?: string
  readonly disposition?: ResourceDownloadDisposition
  readonly responseContentType?: string
  readonly expiresInSeconds?: number
}

interface PresignDownloadResult {
  readonly downloadUrl: string
  readonly expiresAt: string
}

interface StoredObjectHead {
  readonly contentLength: number
  readonly contentType: string | null
  readonly etag: string | null
}

interface PutObjectRequest {
  readonly objectKey?: string
  readonly prefix?: StorageKeyPrefix
  readonly mimeType: string
  readonly body: Uint8Array
}

interface PutObjectResult {
  readonly objectKey: string
  readonly sizeBytes: number
  readonly etag: string | null
}

/** `getObject` 读取选项：提供 `maxBytes` 时在超限的第一时间中止，避免超大对象占满内存 */
interface GetObjectOptions {
  readonly maxBytes?: number
}

export interface StorageServiceShape {
  /** 生成短有效期 S3 直传预签名 URL，使用随机对象键并签名 `Content-Length`。`Content-Type` 由上传方提供。 */
  readonly presignUpload: (
    req: PresignUploadRequest,
  ) => Effect.Effect<PresignUploadResult, AppError>
  /** 服务端直写对象至私有桶，供导出、归档等后台任务使用 */
  readonly putObject: (req: PutObjectRequest) => Effect.Effect<PutObjectResult, AppError>
  /** 查询对象存储元数据（`confirmUpload` 确认前核验对象真实存在与字节大小一致） */
  readonly headObject: (objectKey: string) => Effect.Effect<StoredObjectHead | null, AppError>
  /** 读取对象字节内容（导入任务等服务端处理私有桶文件时使用），对象不存在返回 `null`；可传 `maxBytes` 限制读取体积 */
  readonly getObject: (
    objectKey: string,
    options?: GetObjectOptions,
  ) => Effect.Effect<Uint8Array | null, AppError>
  /** 生成短有效期私有桶预签名下载 URL，不经 Node 内存转发文件流 */
  readonly presignDownload: (
    req: PresignDownloadRequest,
  ) => Effect.Effect<PresignDownloadResult, AppError>
  readonly deleteObject: (objectKey: string) => Effect.Effect<void, AppError>
}

const DEFAULT_UPLOAD_TTL_SECONDS = 300
const DEFAULT_DOWNLOAD_TTL_SECONDS = 300
const MIN_PRESIGN_TTL_SECONDS = 1
const MAX_PRESIGN_TTL_SECONDS = 3_600
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
// 仅归档键允许扩展名，每个分隔符两侧都必须有合法字符。
const SAFE_OBJECT_KEY_PATTERN =
  /^(?:(?:uploads|avatars|exports|imports)\/[\w-]+(?:\/[\w-]+)*|archives\/[\w-]+(?:[/.][\w-]+)*)$/

function buildRandomObjectKey(nowMs: number, prefix: StorageKeyPrefix = 'uploads'): string {
  const datePart = Temporal.Instant.fromEpochMilliseconds(nowMs)
    .toZonedDateTimeISO('UTC')
    .toPlainDate()
    .toString()
    .replaceAll('-', '/')
  return `${prefix}/${datePart}/${randomUUID()}`
}

export const createStorageObjectKey = Effect.fnUntraced(function* (prefix: StorageKeyPrefix) {
  return buildRandomObjectKey(yield* Clock.currentTimeMillis, prefix)
})

function assertSafeObjectKey(objectKey: string): Effect.Effect<void, AppError> {
  if (!SAFE_OBJECT_KEY_PATTERN.test(objectKey)) {
    return appError('UNPROCESSABLE_ENTITY', { reason: '非法的对象存储键路径' })
  }
  return Effect.void
}

function resolveValidatedTtl(
  requested: number | undefined,
  fallback: number,
): Effect.Effect<number, AppError> {
  const ttl = requested ?? fallback
  if (
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_PRESIGN_TTL_SECONDS ||
    ttl > MAX_PRESIGN_TTL_SECONDS
  ) {
    return appError('UNPROCESSABLE_ENTITY', {
      reason: `预签名有效期必须为 ${MIN_PRESIGN_TTL_SECONDS}-${MAX_PRESIGN_TTL_SECONDS} 秒之间的整数`,
    })
  }
  return Effect.succeed(ttl)
}

function buildContentDisposition(
  disposition: ResourceDownloadDisposition,
  filename?: string,
): string {
  if (!filename) {
    return disposition
  }
  return createContentDisposition(filename, { type: disposition })
}

function isS3NotFoundError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') {
    return false
  }
  const err = cause as {
    readonly name?: unknown
    readonly $metadata?: { readonly httpStatusCode?: unknown }
  }
  return (
    err.name === 'NotFound' || err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404
  )
}

type StreamReadResult =
  | { readonly kind: 'ok'; readonly bytes: Uint8Array }
  | { readonly kind: 'too_large' }

/**
 * 逐块读取 Web Stream 并累计字节数，超限时立即取消流并返回 DU，
 * 避免 `transformToByteArray()` 对超大对象做无界缓冲导致 OOM。
 */
async function readStreamWithLimit(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<StreamReadResult> {
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- 流必须逐块顺序消费并累计字节数
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    total += value.byteLength
    if (total > maxBytes) {
      return { kind: 'too_large' }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { kind: 'ok', bytes }
}

/**
 * S3 兼容对象存储服务（统一适配 MinIO / 阿里云 OSS / 腾讯云 COS / Cloudflare R2 + 对称 `StubLayer`）。
 */
export class StorageService extends Context.Service<StorageService, StorageServiceShape>()(
  '@verluma/api/StorageService',
) {
  static layerS3(env: AppEnv) {
    return Layer.effect(
      StorageService,
      Effect.acquireRelease(
        Effect.sync(
          () =>
            new S3Client({
              endpoint: env.S3_ENDPOINT,
              region: env.S3_REGION,
              forcePathStyle: env.S3_FORCE_PATH_STYLE,
              credentials: {
                accessKeyId: env.S3_ACCESS_KEY_ID,
                secretAccessKey: env.S3_SECRET_ACCESS_KEY,
              },
            }),
        ),
        (client) =>
          Effect.sync(() => {
            client.destroy()
          }),
      ).pipe(
        Effect.map((client) =>
          StorageService.of({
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
                const ttl = yield* resolveValidatedTtl(
                  req.expiresInSeconds,
                  DEFAULT_UPLOAD_TTL_SECONDS,
                )
                const nowMs = yield* Clock.currentTimeMillis
                const objectKey = buildRandomObjectKey(nowMs, req.prefix ?? 'uploads')
                // 安全提示：预签名 PUT 的 `Content-Type` 不在 AWS S3 签名头范围内，上传方可任意改写，
                // 因此 `headObject().contentType` 绝不能作为安全控制边界；服务端消费对象前必须
                // 基于真实字节校验文件魔数（如 xlsx 的 ZIP 魔数）或文本编码，而不是信任该元数据。
                const command = new PutObjectCommand({
                  Bucket: env.S3_BUCKET,
                  Key: objectKey,
                  ContentType: req.mimeType,
                  ContentLength: req.sizeBytes,
                })
                const uploadUrl = yield* Effect.tryPromise({
                  try: () => getSignedUrl(client, command, { expiresIn: ttl }),
                  catch: (cause) =>
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: '生成 S3 上传预签名地址失败',
                    }),
                })
                return {
                  objectKey,
                  uploadUrl,
                  method: 'PUT' as const,
                  headers: {
                    'content-type': req.mimeType,
                    'content-length': String(req.sizeBytes),
                  },
                  minSizeBytes: 1,
                  maxSizeBytes,
                  expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
                }
              }),

            putObject: (req) =>
              Effect.gen(function* () {
                const objectKey =
                  req.objectKey ?? (yield* createStorageObjectKey(req.prefix ?? 'exports'))
                yield* assertSafeObjectKey(objectKey)
                const res = yield* Effect.tryPromise({
                  try: (abortSignal) =>
                    client.send(
                      new PutObjectCommand({
                        Bucket: env.S3_BUCKET,
                        Key: objectKey,
                        ContentType: req.mimeType,
                        ContentLength: req.body.byteLength,
                        Body: req.body,
                      }),
                      { abortSignal },
                    ),
                  catch: (cause) =>
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: '写入对象至私有存储桶失败',
                    }),
                })
                return {
                  objectKey,
                  sizeBytes: req.body.byteLength,
                  etag: res.ETag?.replaceAll('"', '') ?? null,
                }
              }),

            headObject: (objectKey) =>
              Effect.gen(function* () {
                yield* assertSafeObjectKey(objectKey)
                return yield* Effect.tryPromise({
                  try: async (): Promise<StoredObjectHead | null> => {
                    try {
                      const res = await client.send(
                        new HeadObjectCommand({
                          Bucket: env.S3_BUCKET,
                          Key: objectKey,
                        }),
                      )
                      return {
                        contentLength: Number(res.ContentLength ?? 0),
                        contentType: res.ContentType ?? null,
                        etag: res.ETag?.replaceAll('"', '') ?? null,
                      }
                    } catch (cause) {
                      if (isS3NotFoundError(cause)) {
                        return null
                      }
                      throw cause
                    }
                  },
                  catch: (cause) =>
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: '校验对象存储元数据失败',
                    }),
                })
              }),

            getObject: (objectKey, options) =>
              Effect.gen(function* () {
                yield* assertSafeObjectKey(objectKey)
                const maxBytes = options?.maxBytes
                const readError = (cause: unknown) =>
                  appError('INTERNAL_SERVER_ERROR', undefined, {
                    cause,
                    why: '读取对象存储内容失败',
                  })
                return yield* Effect.acquireUseRelease(
                  Effect.tryPromise({
                    try: async (abortSignal) => {
                      try {
                        const response = await client.send(
                          new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }),
                          { abortSignal },
                        )
                        return {
                          body: response.Body,
                          contentLength: response.ContentLength,
                          reader: undefined as ReadableStreamDefaultReader<Uint8Array> | undefined,
                        }
                      } catch (cause) {
                        if (isS3NotFoundError(cause)) {
                          return null
                        }
                        throw cause
                      }
                    },
                    catch: readError,
                  }),
                  Effect.fnUntraced(function* (object) {
                    if (!object?.body) {
                      return null
                    }
                    const { body, contentLength } = object
                    if (
                      maxBytes !== undefined &&
                      contentLength !== undefined &&
                      contentLength > maxBytes
                    ) {
                      return yield* appError('UNPROCESSABLE_ENTITY', {
                        reason: `对象大小 ${contentLength} 字节超过允许读取的上限 ${maxBytes} 字节`,
                      })
                    }
                    object.reader = body.transformToWebStream().getReader()
                    const reader = object.reader
                    const read = yield* Effect.tryPromise({
                      try: () => readStreamWithLimit(reader, maxBytes ?? Number.POSITIVE_INFINITY),
                      catch: readError,
                    })
                    if (read.kind === 'too_large') {
                      return yield* appError('UNPROCESSABLE_ENTITY', {
                        reason: `对象大小超过允许读取的上限 ${maxBytes} 字节`,
                      })
                    }
                    return read.bytes
                  }),
                  (object) =>
                    Effect.tryPromise({
                      try: async () => {
                        if (object?.reader) {
                          try {
                            await object.reader.cancel()
                          } finally {
                            object.reader.releaseLock()
                          }
                        } else if (object?.body instanceof Readable) {
                          object.body.destroy()
                        } else {
                          await object?.body?.transformToWebStream().cancel()
                        }
                      },
                      catch: readError,
                    }).pipe(Effect.ignore),
                )
              }),

            presignDownload: (req) =>
              Effect.gen(function* () {
                yield* assertSafeObjectKey(req.objectKey)
                const ttl = yield* resolveValidatedTtl(
                  req.expiresInSeconds,
                  DEFAULT_DOWNLOAD_TTL_SECONDS,
                )
                const nowMs = yield* Clock.currentTimeMillis
                const command = new GetObjectCommand({
                  Bucket: env.S3_BUCKET,
                  Key: req.objectKey,
                  ResponseContentDisposition: buildContentDisposition(
                    req.disposition ?? 'attachment',
                    req.filename,
                  ),
                  ResponseContentType: req.responseContentType,
                })
                const downloadUrl = yield* Effect.tryPromise({
                  try: () => getSignedUrl(client, command, { expiresIn: ttl }),
                  catch: (cause) =>
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: '生成 S3 私有下载预签名地址失败',
                    }),
                })
                return {
                  downloadUrl,
                  expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
                }
              }),

            deleteObject: (objectKey) =>
              Effect.gen(function* () {
                yield* assertSafeObjectKey(objectKey)
                yield* Effect.tryPromise({
                  try: async () => {
                    await client.send(
                      new DeleteObjectCommand({
                        Bucket: env.S3_BUCKET,
                        Key: objectKey,
                      }),
                    )
                  },
                  catch: (cause) =>
                    appError('INTERNAL_SERVER_ERROR', undefined, {
                      cause,
                      why: '删除 S3 存储对象失败',
                    }),
                })
              }),
          }),
        ),
      ),
    )
  }

  /** 对称 Stub Layer：本地测试与无 MinIO 环境下生成确定性签名 URL 并模拟对象元信息与删除 */
  static layerStub(baseUrl = 'https://storage.verluma.local') {
    const objects = new Map<string, StoredObjectHead>()
    const objectBodies = new Map<string, Uint8Array>()
    const deletedKeys: string[] = []
    return Layer.succeed(
      StorageService,
      StorageService.of({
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
            // Stub 态预登记已就绪对象，便于无外部 MinIO 的集成测试验证 confirmUpload 闭环
            objects.set(objectKey, {
              contentLength: req.sizeBytes,
              contentType: req.mimeType,
              etag: `stub-etag-${objectKey.slice(-8)}`,
            })
            return {
              objectKey,
              uploadUrl: `${baseUrl}/${objectKey}?X-Stub-Sign=upload`,
              method: 'PUT' as const,
              headers: {
                'content-type': req.mimeType,
                'content-length': String(req.sizeBytes),
              },
              minSizeBytes: 1,
              maxSizeBytes,
              expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
            }
          }),

        putObject: (req) =>
          Effect.gen(function* () {
            const objectKey =
              req.objectKey ?? (yield* createStorageObjectKey(req.prefix ?? 'exports'))
            yield* assertSafeObjectKey(objectKey)
            const etag = `stub-etag-${objectKey.slice(-8)}`
            objects.set(objectKey, {
              contentLength: req.body.byteLength,
              contentType: req.mimeType,
              etag,
            })
            objectBodies.set(objectKey, req.body)
            return {
              objectKey,
              sizeBytes: req.body.byteLength,
              etag,
            }
          }),

        headObject: (objectKey) =>
          Effect.gen(function* () {
            yield* assertSafeObjectKey(objectKey)
            return objects.get(objectKey) ?? null
          }),

        getObject: (objectKey, options) =>
          Effect.gen(function* () {
            yield* assertSafeObjectKey(objectKey)
            const body = objectBodies.get(objectKey) ?? null
            const maxBytes = options?.maxBytes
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
            const ttl = yield* resolveValidatedTtl(
              req.expiresInSeconds,
              DEFAULT_DOWNLOAD_TTL_SECONDS,
            )
            const nowMs = yield* Clock.currentTimeMillis
            return {
              downloadUrl: `${baseUrl}/${req.objectKey}?X-Stub-Sign=download`,
              expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
            }
          }),

        deleteObject: (objectKey) =>
          Effect.gen(function* () {
            yield* assertSafeObjectKey(objectKey)
            objects.delete(objectKey)
            objectBodies.delete(objectKey)
            deletedKeys.push(objectKey)
          }),
      }),
    )
  }
}
