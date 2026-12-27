import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { parseEnv as parseDotEnv } from 'node:util'

import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CreateBucketCommand,
  ListMultipartUploadsCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Context, Effect, Layer } from 'effect'
import { vi } from 'vitest'

import { collectStaleMultipart } from '#features/resources/tasks'
import { DbService } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { storageMultipartUploads } from '@verluma/db/schema'

import { parseEnv } from './env.ts'
import { storageStreams } from './storage-stream.ts'
import { StorageService } from './storage.layer.ts'

it.effect(
  '直传与分段上传完成后必须取得强 ETag 或有效版本',
  () =>
    Effect.gen(function* () {
      const harness = yield* Effect.acquireRelease(
        Effect.promise(() => createPgliteTestHarness()),
        (h) => Effect.promise(() => h.close()),
      )
      const db = Context.get(yield* Layer.build(harness.dbLayer), DbService)
      const client = new S3Client({
        region: 'us-east-1',
        requestChecksumCalculation: 'WHEN_REQUIRED',
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => client.destroy()))
      const sdk: { send(command: Parameters<typeof client.send>[0]): Promise<unknown> } = client
      using send = vi.spyOn(sdk, 'send').mockRejectedValue(new Error('意外的存储请求'))
      const storage = storageStreams(client, 'test')
      const stage = (size = 1) =>
        storage
          .stage({
            objectKey: 'exports/' + randomUUID(),
            mimeType: 'text/plain',
            maxBytes: size,
            produce: (write, signal) => write(Buffer.alloc(size), signal),
          })
          .pipe(Effect.provideService(DbService, db))
      send.mockResolvedValueOnce({ ETag: 'W/"weak"', VersionId: 'null' })
      assert.strictEqual((yield* Effect.flip(stage())).code, 'STATE_TRANSITION_CONFLICT')
      send.mockResolvedValueOnce({ ETag: 'W/"weak"', VersionId: 'v1' })
      assert.include(yield* stage(), { etag: null, versionId: 'v1' })
      send.mockResolvedValueOnce({ ETag: '"strong"' })
      const file = yield* stage()
      assert.include(file, { etag: 'strong', versionId: null })
      const read = storage.downloadTo({
        ...file,
        etag: 'W/"weak"',
        maxBytes: 1,
        write: async () => {},
      })
      assert.strictEqual((yield* Effect.flip(read)).code, 'STATE_TRANSITION_CONFLICT')
      send
        .mockResolvedValueOnce({ UploadId: 'multipart' })
        .mockResolvedValueOnce({ ETag: '"part-1"' })
        .mockResolvedValueOnce({ ETag: '"part-2"' })
        .mockResolvedValueOnce({ ETag: '""' })
      assert.strictEqual(
        (yield* Effect.flip(stage(5 * 1024 * 1024 + 1))).code,
        'STATE_TRANSITION_CONFLICT',
      )
      assert.isFalse(
        send.mock.calls.some(([command]) => command instanceof AbortMultipartUploadCommand),
      )
      assert.isEmpty(yield* db.use((d) => d.select().from(storageMultipartUploads)))
    }),
  30000,
)

const endpoint = process.env['VERLUMA_TEST_TRANSFER_S3']
const database = process.env['VERLUMA_TEST_TRANSFER_DATABASE_URL']
it.skipIf(!endpoint || !database)(
  '隔离存储桶实测小文件、跨页分段、条件读取与取消清理',
  async () => {
    const Bucket = 'transfer-' + randomUUID()
    const env = parseEnv({
      ...parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8')),
      NODE_ENV: 'test',
      S3_ENDPOINT: endpoint,
      S3_BUCKET: Bucket,
      S3_ACCESS_KEY_ID: 'xfer-test',
      S3_SECRET_ACCESS_KEY: 'temporary-test-only',
      S3_FORCE_PATH_STYLE: 'true',
      S3_REGION: 'us-east-1',
    })
    const client = new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION,
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    })
    try {
      await client.send(new CreateBucketCommand({ Bucket }))
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const storage = Context.get(
              yield* Layer.build(StorageService.layerS3(env)),
              StorageService,
            )
            const maxBytes = 16 * 1024 * 1024
            for (const pages of [1, 3000]) {
              const expected = createHash('sha256')
              const file = yield* storage.stage({
                objectKey: 'exports/' + randomUUID(),
                mimeType: 'text/plain',
                maxBytes,
                produce: async (write, signal) => {
                  for (let i = 0; i < pages; i++) {
                    const chunk = Buffer.alloc(4093, i % 251)
                    expected.update(chunk)
                    // oxlint-disable-next-line no-await-in-loop -- 逐页确认背压
                    await write(chunk, signal)
                  }
                },
              })
              assert.strictEqual(file.sizeBytes, 4093 * pages)
              assert.strictEqual(file.checksumSha256, expected.digest('hex'))
              const actual = yield* storage.downloadTo({ ...file, maxBytes, write: async () => {} })
              assert.strictEqual(actual, file.checksumSha256)
              const mismatch = yield* Effect.flip(
                storage.downloadTo({
                  ...file,
                  etag: 'mismatch',
                  maxBytes,
                  write: async () => {
                    throw new Error('不可读取')
                  },
                }),
              )
              assert.strictEqual(mismatch.code, 'STATE_TRANSITION_CONFLICT')
            }
            // 生产者先中断，服务端已创建上传但 SDK 还没有把 UploadId 交给调用方。
            const created = Promise.withResolvers<void>()
            const release = Promise.withResolvers<void>()
            client.middlewareStack.add(
              (next, context) => async (args) => {
                const result = await next(args)
                if (context.commandName === 'CreateMultipartUploadCommand') {
                  created.resolve()
                  await release.promise
                }
                return result
              },
              { step: 'initialize', name: 'pauseCreatedUpload' },
            )
            const delayed = storageStreams(client, Bucket)
            const abandoned = 'exports/' + randomUUID()
            yield* Effect.flip(
              delayed.stage({
                objectKey: abandoned,
                mimeType: 'text/plain',
                maxBytes,
                produce: async (write) => {
                  const producer = new AbortController()
                  const pending = write(Buffer.alloc(6 * 1024 * 1024), producer.signal)
                  await Promise.race([created.promise, pending])
                  producer.abort()
                  release.resolve()
                  throw new Error('生产者中断')
                },
              }),
            )
            client.middlewareStack.remove('pauseCreatedUpload')
            const remaining = yield* Effect.promise(() =>
              client.send(new ListMultipartUploadsCommand({ Bucket })),
            )
            assert.strictEqual(remaining.Uploads?.length ?? 0, 0)
            assert.isNull(yield* storage.headObject(abandoned))

            const key = 'exports/' + randomUUID()
            yield* Effect.flip(
              storage.stage({
                objectKey: key,
                mimeType: 'text/plain',
                maxBytes,
                produce: async (write, signal) => {
                  await write(Buffer.alloc(6 * 1024 * 1024), signal)
                  throw new Error('主动终止生产者')
                },
              }),
            )
            assert.isNull(yield* storage.headObject(key))
            const db = yield* DbService
            // 已经上传第一段，此时引擎遭遇确定性错误且存储中止请求失败。
            // 原错误仍不可重试，上传标识留给独立巡检。
            const stalled = 'exports/' + randomUUID()
            client.middlewareStack.add(
              (next, context) => async (args) => {
                if (context.commandName === 'AbortMultipartUploadCommand') {
                  throw new Error('模拟存储暂不可用')
                }
                return next(args)
              },
              { step: 'initialize', name: 'failAbort' },
            )
            const terminal = appError('INTERNAL_SERVER_ERROR', undefined, { retryable: false })
            const failure = yield* Effect.flip(
              delayed.stage({
                objectKey: stalled,
                mimeType: 'text/plain',
                maxBytes,
                produce: async (write, signal) => {
                  await write(Buffer.alloc(6 * 1024 * 1024), signal)
                  throw terminal
                },
              }),
            )
            client.middlewareStack.remove('failAbort')
            const marked = yield* db.use((d) =>
              d
                .update(storageMultipartUploads)
                .set({ nextRetryAt: Temporal.Instant.fromEpochMilliseconds(0) })
                .where(eq(storageMultipartUploads.objectKey, stalled))
                .returning(),
            )
            assert.lengthOf(marked, 1)
            yield* collectStaleMultipart(10).pipe(Effect.provideService(StorageService, storage))
            assert.strictEqual(failure, terminal)
            assert.strictEqual(failure.retryable, false)

            const target = { Bucket, Key: 'exports/' + randomUUID() }
            const { UploadId } = yield* Effect.promise(() =>
              client.send(new CreateMultipartUploadCommand(target)),
            )
            yield* db.use((d) =>
              d
                .insert(storageMultipartUploads)
                .values({ objectKey: target.Key, uploadId: UploadId! }),
            )
            yield* Effect.promise(() =>
              client.send(
                new UploadPartCommand({
                  ...target,
                  UploadId,
                  PartNumber: 1,
                  Body: Buffer.alloc(5 * 1024 * 1024),
                }),
              ),
            )
            const before = yield* Effect.promise(() =>
              client.send(new ListMultipartUploadsCommand({ Bucket })),
            )
            assert.strictEqual(before.Uploads?.length, 1)
            yield* collectStaleMultipart(10).pipe(Effect.provideService(StorageService, storage))
          }),
        ).pipe(Effect.provide(DbService.layerPostgres(database!))),
      )
      const { Uploads } = await client.send(new ListMultipartUploadsCommand({ Bucket }))
      assert.strictEqual(Uploads?.length ?? 0, 0)
    } finally {
      client.destroy()
    }
  },
  30000,
)
