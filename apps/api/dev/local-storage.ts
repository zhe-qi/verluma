import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'

import { create as createContentDisposition } from 'content-disposition'
import { Clock, Effect, Layer } from 'effect'
import { SignJWT, jwtVerify } from 'jose'
import { z } from 'zod'

import type { createHttpApp } from '#http/app'
import { assertOutsideTransaction } from '#infra/db.layer'
import { storageOperation, type StorageStreams } from '#infra/storage-stream'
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
  type StorageServiceShape,
  type StoredObjectHead,
} from '#infra/storage.layer'
import { appError } from '#shared/errors'

const DEV_STORAGE_UPLOAD_PATH = '/_dev/storage/upload'
const DEV_STORAGE_DOWNLOAD_PATH = '/_dev/storage/download'

const StoredMetaSchema = z.object({
  contentType: z.string().nullable(),
  contentLength: z.number().int().nonnegative(),
  etag: z.string(),
  checksumSha256: z.string(),
  versionId: z.string(),
})

type StoredMeta = z.infer<typeof StoredMetaSchema>

const UploadTokenPayloadSchema = z.object({
  op: z.literal('put'),
  key: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().positive(),
  checksumSha256: z.string().nullable(),
})

const DownloadTokenPayloadSchema = z.object({
  op: z.literal('get'),
  key: z.string(),
  versionId: z.string().nullable(),
  disposition: z.string(),
  contentType: z.string().nullable(),
})

export interface LocalStorageOptions {
  /** 本地磁盘持久化根目录（例如 `.cache/dev-lite/storage`） */
  readonly rootDir: string
  /** 动态读取当前对外 API 根地址（兼容端口冲突自动切换后的 `APP_PUBLIC_URL`） */
  readonly getPublicUrl: () => string
  /** 预签名 URL 签名密钥（仅本地开发态使用） */
  readonly signingSecret: string
}

export interface LocalDevStorageHandle {
  readonly service: StorageServiceShape
  readonly layer: Layer.Layer<StorageService>
  readonly registerRoutes: (app: Awaited<ReturnType<typeof createHttpApp>>) => Promise<void>
}

function isErrnoWithCode(cause: unknown, code: string): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause as { readonly code?: unknown }).code === code
  )
}

function safeJoinUnder(baseDir: string, relativeParts: readonly string[]): string {
  const normalizedBase = resolve(baseDir)
  const target = resolve(normalizedBase, ...relativeParts)
  if (target !== normalizedBase && !target.startsWith(`${normalizedBase}${sep}`)) {
    throw new Error('非法的本地存储文件路径')
  }
  return target
}

function computeDigests(bytes: Uint8Array) {
  return {
    etag: createHash('md5').update(bytes).digest('hex'),
    checksumSha256Hex: createHash('sha256').update(bytes).digest('hex'),
    checksumSha256Base64: createHash('sha256').update(bytes).digest('base64'),
  } as const
}

class InvalidUpload extends Error {
  constructor(readonly kind: 'too_large' | 'size_mismatch' | 'checksum') {
    super(kind)
  }
}

/**
 * 零新增依赖的本地磁盘对象存储（仅限 `pnpm dev:lite` 使用）：
 * - 基于 `node:fs/promises` 落盘，利用 `flag: 'wx'` 实现与 S3 `IfNoneMatch: '*'` 一致的原子防覆盖；
 * - 基于 `jose` HS256 JWT 签发与校验短有效期预签名 URL，配合开发态 Fastify `/_dev/storage/*` 路由承接浏览器直传与下载。
 */
export function createLocalDevStorage(options: LocalStorageOptions): LocalDevStorageHandle {
  const blobsDir = resolve(options.rootDir, 'blobs')
  const metaDir = resolve(options.rootDir, 'meta')
  const secretKey = new TextEncoder().encode(options.signingSecret)

  const blobPathFor = (objectKey: string) => safeJoinUnder(blobsDir, objectKey.split('/'))
  const metaPathFor = (objectKey: string) => safeJoinUnder(metaDir, [`${objectKey}.json`])

  const readMeta = async (objectKey: string): Promise<StoredMeta | null> => {
    try {
      const raw = await readFile(metaPathFor(objectKey), 'utf8')
      const parsed = StoredMetaSchema.safeParse(JSON.parse(raw))
      return parsed.success ? parsed.data : null
    } catch (cause) {
      if (isErrnoWithCode(cause, 'ENOENT')) {
        return null
      }
      throw cause
    }
  }

  const writeObjectToDisk = async (
    objectKey: string,
    bytes: Uint8Array,
    contentType: string,
    exclusive: boolean,
  ): Promise<StoredMeta> => {
    const blobPath = blobPathFor(objectKey)
    const metaPath = metaPathFor(objectKey)
    await Promise.all([
      mkdir(dirname(blobPath), { recursive: true }),
      mkdir(dirname(metaPath), { recursive: true }),
    ])
    const { etag, checksumSha256Hex } = computeDigests(bytes)
    const meta: StoredMeta = {
      contentType,
      contentLength: bytes.byteLength,
      etag,
      checksumSha256: checksumSha256Hex,
      versionId: randomUUID(),
    }
    await writeFile(blobPath, bytes, exclusive ? { flag: 'wx' } : undefined)
    await writeFile(metaPath, JSON.stringify(meta), 'utf8')
    return meta
  }

  const streamToDisk = async (
    req: Parameters<StorageStreams['stage']>[0],
    signal: AbortSignal,
    expected?: { size: number; checksum: string | null },
  ) => {
    const { objectKey } = req
    const blob = blobPathFor(objectKey)
    const meta = metaPathFor(objectKey)
    await Promise.all([
      mkdir(dirname(blob), { recursive: true }),
      mkdir(dirname(meta), { recursive: true }),
    ])
    const handle = await open(blob, 'wx', 0o600)
    let complete = false
    try {
      const hash = createHash('sha256')
      const etag = createHash('md5')
      let total = 0
      try {
        await req.produce(async (chunk, producer) => {
          const combined = AbortSignal.any([signal, producer])
          combined.throwIfAborted()
          total += chunk.byteLength
          if (total > req.maxBytes) {
            throw new InvalidUpload('too_large')
          }
          hash.update(chunk)
          etag.update(chunk)
          await handle.writeFile(chunk, { signal: combined })
        }, signal)
      } finally {
        await handle.close()
      }
      signal.throwIfAborted()
      if (expected && total !== expected.size) {
        throw new InvalidUpload('size_mismatch')
      }
      const digest = hash.digest()
      if (expected?.checksum && digest.toString('base64') !== expected.checksum) {
        throw new InvalidUpload('checksum')
      }
      const data: StoredMeta = {
        etag: etag.digest('hex'),
        versionId: randomUUID(),
        checksumSha256: digest.toString('hex'),
        contentLength: total,
        contentType: req.mimeType,
      }
      await writeFile(meta, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
      complete = true
      return {
        objectKey,
        sizeBytes: total,
        etag: data.etag,
        versionId: data.versionId,
        checksumSha256: data.checksumSha256,
      }
    } finally {
      if (!complete) {
        await unlink(blob)
      }
    }
  }
  const service: StorageServiceShape = {
    abortMultipart: () => Effect.void,
    stage: (req) =>
      Effect.gen(function* () {
        yield* assertOutsideTransaction('local.stage')
        yield* assertSafeObjectKey(req.objectKey)
        return yield* storageOperation((signal) => streamToDisk(req, signal))
      }),
    downloadTo: (req) =>
      Effect.gen(function* () {
        yield* assertOutsideTransaction('local.downloadTo')
        yield* assertSafeObjectKey(req.objectKey)
        return yield* storageOperation(async (signal) => {
          const meta = await readMeta(req.objectKey)
          if (
            !meta ||
            (!req.versionId && !req.etag) ||
            req.sizeBytes > req.maxBytes ||
            req.sizeBytes !== meta.contentLength ||
            (req.etag && normalizeObjectEtag(req.etag) !== meta.etag) ||
            (req.versionId && req.versionId !== meta.versionId)
          ) {
            throw objectVersionConflict()
          }
          let total = 0
          const hash = createHash('sha256')
          for await (const chunk of createReadStream(blobPathFor(req.objectKey), { signal })) {
            if (!(chunk instanceof Uint8Array) || (total += chunk.byteLength) > req.sizeBytes) {
              throw objectVersionConflict()
            }
            hash.update(chunk)
            await req.write(chunk, signal)
          }
          const digest = hash.digest('hex')
          if (total !== req.sizeBytes || digest !== meta.checksumSha256) {
            throw objectVersionConflict()
          }
          return digest
        })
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
        const expSec = Math.floor(nowMs / 1_000) + ttl

        const token = yield* Effect.tryPromise({
          try: () =>
            new SignJWT({
              op: 'put',
              key: objectKey,
              contentType: req.mimeType,
              sizeBytes: req.sizeBytes,
              checksumSha256: checksumHeader ?? null,
            })
              .setProtectedHeader({ alg: 'HS256' })
              .setExpirationTime(expSec)
              .sign(secretKey),
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '生成本地开发上传预签名令牌失败',
            }),
        })

        const baseUrl = options.getPublicUrl().replace(/\/+$/, '')
        return {
          objectKey,
          uploadUrl: `${baseUrl}${DEV_STORAGE_UPLOAD_PATH}?token=${encodeURIComponent(token)}`,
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
        const objectKey = req.objectKey ?? (yield* createStorageObjectKey(req.prefix ?? 'objects'))
        yield* assertSafeObjectKey(objectKey)
        const meta = yield* Effect.tryPromise({
          try: () => writeObjectToDisk(objectKey, req.body, req.mimeType, false),
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '写入本地开发对象存储失败',
            }),
        })
        return {
          objectKey,
          sizeBytes: meta.contentLength,
          etag: meta.etag,
          versionId: meta.versionId,
        }
      }),

    headObject: (objectKey) =>
      Effect.gen(function* () {
        yield* assertSafeObjectKey(objectKey)
        return yield* Effect.tryPromise({
          try: async (): Promise<StoredObjectHead | null> => {
            const meta = await readMeta(objectKey)
            if (!meta) {
              return null
            }
            try {
              const fileStat = await stat(blobPathFor(objectKey))
              return {
                contentLength: fileStat.size,
                contentType: meta.contentType,
                etag: meta.etag,
                versionId: meta.versionId,
                checksumSha256: meta.checksumSha256,
              }
            } catch (cause) {
              if (isErrnoWithCode(cause, 'ENOENT')) {
                return null
              }
              throw cause
            }
          },
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '查询本地开发对象元数据失败',
            }),
        })
      }),

    getObject: (objectKey, getOptions) =>
      Effect.gen(function* () {
        yield* assertSafeObjectKey(objectKey)
        const loaded = yield* Effect.tryPromise({
          try: async () => {
            const meta = await readMeta(objectKey)
            if (!meta) {
              return null
            }
            try {
              const fileStat = await stat(blobPathFor(objectKey))
              return { meta, size: fileStat.size }
            } catch (cause) {
              if (isErrnoWithCode(cause, 'ENOENT')) {
                return null
              }
              throw cause
            }
          },
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '读取本地开发对象元数据失败',
            }),
        })

        if (!loaded) {
          if (getOptions?.expectedEtag || getOptions?.expectedVersionId) {
            return yield* objectVersionConflict()
          }
          return null
        }

        if (
          (getOptions?.expectedEtag !== undefined &&
            normalizeObjectEtag(getOptions.expectedEtag) !== loaded.meta.etag) ||
          (getOptions?.expectedVersionId !== undefined &&
            getOptions.expectedVersionId !== loaded.meta.versionId)
        ) {
          return yield* objectVersionConflict()
        }

        const maxBytes = getOptions?.maxBytes
        if (maxBytes !== undefined && loaded.size > maxBytes) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: `对象大小 ${loaded.size} 字节超过允许读取的上限 ${maxBytes} 字节`,
          })
        }

        const bytes = yield* Effect.tryPromise({
          try: async () => new Uint8Array(await readFile(blobPathFor(objectKey))),
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '读取本地开发对象内容失败',
            }),
        })

        if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: `对象大小超过允许读取的上限 ${maxBytes} 字节`,
          })
        }
        return bytes
      }),

    presignDownload: (req) =>
      Effect.gen(function* () {
        yield* assertSafeObjectKey(req.objectKey)
        const ttl = yield* resolveValidatedTtl(req.expiresInSeconds, DEFAULT_DOWNLOAD_TTL_SECONDS)
        const nowMs = yield* Clock.currentTimeMillis
        const expSec = Math.floor(nowMs / 1_000) + ttl
        const disposition = req.filename
          ? createContentDisposition(req.filename, { type: req.disposition ?? 'attachment' })
          : (req.disposition ?? 'attachment')

        const token = yield* Effect.tryPromise({
          try: () =>
            new SignJWT({
              op: 'get',
              key: req.objectKey,
              versionId: req.versionId ?? null,
              disposition,
              contentType: req.responseContentType ?? null,
            })
              .setProtectedHeader({ alg: 'HS256' })
              .setExpirationTime(expSec)
              .sign(secretKey),
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '生成本地开发下载预签名令牌失败',
            }),
        })

        const baseUrl = options.getPublicUrl().replace(/\/+$/, '')
        return {
          downloadUrl: `${baseUrl}${DEV_STORAGE_DOWNLOAD_PATH}?token=${encodeURIComponent(token)}`,
          expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + ttl * 1_000).toString(),
        }
      }),

    deleteObject: (objectKey) =>
      Effect.gen(function* () {
        yield* assertSafeObjectKey(objectKey)
        yield* Effect.tryPromise({
          try: async () => {
            await Promise.all(
              [blobPathFor(objectKey), metaPathFor(objectKey)].map(async (target) => {
                try {
                  await unlink(target)
                } catch (cause) {
                  if (!isErrnoWithCode(cause, 'ENOENT')) {
                    throw cause
                  }
                }
              }),
            )
          },
          catch: (cause) =>
            appError('INTERNAL_SERVER_ERROR', undefined, {
              cause,
              why: '删除本地开发对象失败',
            }),
        })
      }),
  }

  const registerRoutes = async (app: Awaited<ReturnType<typeof createHttpApp>>) => {
    await app.register(async (scope) => {
      // 预签名直传支持任意文件 MIME（含 application/json、text/plain），移除子作用域默认 parser 并保留原始流。
      scope.removeAllContentTypeParsers()
      scope.addContentTypeParser('*', (_request, payload, done) => {
        done(null, payload)
      })

      scope.put(
        DEV_STORAGE_UPLOAD_PATH,
        { config: { rateLimit: false } },
        async (request, reply) => {
          const query = request.query as { readonly token?: unknown }
          if (typeof query.token !== 'string' || query.token.length === 0) {
            return reply.code(403).send({ message: '缺少预签名上传令牌' })
          }
          let payload: z.infer<typeof UploadTokenPayloadSchema>
          try {
            const verified = await jwtVerify(query.token, secretKey, { algorithms: ['HS256'] })
            const parsed = UploadTokenPayloadSchema.safeParse(verified.payload)
            if (!parsed.success) {
              return reply.code(403).send({ message: '无效的预签名上传令牌' })
            }
            payload = parsed.data
          } catch {
            return reply.code(403).send({ message: '预签名上传令牌无效或已过期' })
          }

          if (request.headers['if-none-match'] !== '*') {
            return reply.code(400).send({ message: '缺少 If-None-Match: * 请求头' })
          }

          const stream = request.body as Readable
          if (
            payload.checksumSha256 !== null &&
            request.headers['x-amz-checksum-sha256'] !== payload.checksumSha256
          ) {
            return reply.code(400).send({ message: '上传文件 SHA-256 校验和不匹配' })
          }

          const contentType =
            typeof request.headers['content-type'] === 'string' &&
            request.headers['content-type'].length > 0
              ? request.headers['content-type']
              : payload.contentType

          try {
            const meta = await streamToDisk(
              {
                objectKey: payload.key,
                mimeType: contentType,
                maxBytes: payload.sizeBytes,
                produce: async (write, signal) => {
                  for await (const chunk of stream) {
                    await write(
                      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
                      signal,
                    )
                  }
                },
              },
              request.signal,
              { size: payload.sizeBytes, checksum: payload.checksumSha256 },
            )
            return reply
              .code(200)
              .header('ETag', `"${meta.etag}"`)
              .header('x-amz-version-id', meta.versionId)
              .send()
          } catch (cause) {
            if (cause instanceof InvalidUpload) {
              if (cause.kind === 'too_large') {
                return reply.code(413).send({ message: '上传内容超出签名声明大小' })
              }
              return reply.code(400).send({
                message:
                  cause.kind === 'size_mismatch'
                    ? '上传字节数与签名声明不一致'
                    : '上传文件 SHA-256 校验和不匹配',
              })
            }
            if (isErrnoWithCode(cause, 'EEXIST')) {
              return reply.code(412).send({ message: '目标对象已存在，拒绝重复覆写' })
            }
            throw cause
          }
        },
      )

      scope.get(
        DEV_STORAGE_DOWNLOAD_PATH,
        { config: { rateLimit: false } },
        async (request, reply) => {
          const query = request.query as { readonly token?: unknown }
          if (typeof query.token !== 'string' || query.token.length === 0) {
            return reply.code(403).send({ message: '缺少预签名下载令牌' })
          }
          let payload: z.infer<typeof DownloadTokenPayloadSchema>
          try {
            const verified = await jwtVerify(query.token, secretKey, { algorithms: ['HS256'] })
            const parsed = DownloadTokenPayloadSchema.safeParse(verified.payload)
            if (!parsed.success) {
              return reply.code(403).send({ message: '无效的预签名下载令牌' })
            }
            payload = parsed.data
          } catch {
            return reply.code(403).send({ message: '预签名下载令牌无效或已过期' })
          }

          const meta = await readMeta(payload.key)
          if (!meta || (payload.versionId !== null && meta.versionId !== payload.versionId)) {
            return reply.code(404).send({ message: '对象不存在' })
          }

          const blobPath = blobPathFor(payload.key)
          try {
            const fileStat = await stat(blobPath)
            const contentType =
              payload.contentType ?? meta.contentType ?? 'application/octet-stream'
            return (
              reply
                .code(200)
                .header('Content-Type', contentType)
                .header('Content-Length', String(fileStat.size))
                .header('Content-Disposition', payload.disposition)
                .header('ETag', `"${meta.etag}"`)
                // 允许管理台跨端口（如 :5173 -> :3000）直接渲染头像与图片预览
                .header('Cross-Origin-Resource-Policy', 'cross-origin')
                .send(createReadStream(blobPath))
            )
          } catch (cause) {
            if (isErrnoWithCode(cause, 'ENOENT')) {
              return reply.code(404).send({ message: '对象不存在' })
            }
            throw cause
          }
        },
      )
    })
  }

  return {
    service,
    layer: Layer.succeed(StorageService, service),
    registerRoutes,
  }
}
