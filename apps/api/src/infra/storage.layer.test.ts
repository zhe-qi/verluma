import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { parseEnv as parseDotEnv } from 'node:util'

import {
  DeleteObjectsCommand,
  type GetObjectCommand,
  type ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { assert, it } from '@effect/vitest'
import { Cause, Context, Effect, Exit, Fiber, Layer, Option } from 'effect'
import { vi } from 'vitest'

import { CurrentTx } from '#infra/db.layer'
import type { AppError } from '#shared/errors'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { storageLayerStub } from '#testing/stubs/index'

import { parseEnv } from './env.ts'
import { StorageService } from './storage.layer.ts'

const testS3 = Effect.fnUntraced(function* (endpoint: string) {
  const example = yield* Effect.promise(() =>
    readFile(resolveWorkspacePath('.env.example'), 'utf8'),
  )
  const env = parseEnv({
    ...parseDotEnv(example),
    NODE_ENV: 'test',
    S3_ENDPOINT: endpoint,
    S3_BUCKET: 'test-bucket',
    S3_FORCE_PATH_STYLE: 'true',
  })
  return Context.get(yield* Layer.build(StorageService.layerS3(env)), StorageService)
})

it.effect('事务内 S3 操作在发送 SDK 请求前失败', () =>
  Effect.gen(function* () {
    const storage = yield* testS3('http://127.0.0.1:1')
    const send = vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(new Error('不应发请求'))
    yield* Effect.gen(function* () {
      const key = 'exports/tx-test'
      const tx = {
        ownerFiberId: yield* Effect.fiberId,
        savepointCounter: { current: 0 },
        afterCommitHooks: [],
      }
      const operations: Effect.Effect<unknown, AppError>[] = [
        storage.getObject(key),
        storage.headObject(key),
        storage.putObject({ objectKey: key, mimeType: 'text/plain', body: Buffer.from('x') }),
        storage.deleteObject(key),
      ]
      for (const operation of operations) {
        const exit = yield* Effect.exit(operation.pipe(Effect.provideService(CurrentTx, tx)))
        assert.isTrue(
          Exit.isFailure(exit) && Cause.pretty(exit.cause).includes('事务内禁止执行 S3'),
        )
      }
      assert.strictEqual(send.mock.calls.length, 0)
    }).pipe(Effect.ensuring(Effect.sync(() => send.mockRestore())))
  }),
)

it.live.each([
  'HEAD',
  'PUT',
  'GET 等响应头',
  'GET 读响应体',
  'GET 声明长度超限',
  'GET 实际长度超限',
])('S3 %s 在适配器释放前关闭 HTTP 流', (mode) =>
  Effect.gen(function* () {
    const seen = Promise.withResolvers<{ url: string; response: ServerResponse }>()
    const closed = Promise.withResolvers<void>()
    const server = createServer((request, response) => {
      response.once('close', closed.resolve)
      seen.resolve({ url: request.url ?? '', response })
      // 保持响应未结束，只有读取方主动销毁或取消才能触发 close。
      if (mode === 'GET 声明长度超限') {
        response.writeHead(200, { 'content-length': '100' })
        response.write('x')
      } else if (mode === 'GET 读响应体' || mode === 'GET 实际长度超限') {
        response.write('test')
      }
    })
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const listening = once(server, 'listening')
        server.listen(0, '127.0.0.1')
        await listening
      }),
      () =>
        Effect.sync(() => {
          server.close()
          server.closeAllConnections()
        }),
    )
    const address = server.address()
    if (!address || typeof address === 'string') {
      return yield* Effect.die('缺少测试端口')
    }
    const storage = yield* testS3(`http://127.0.0.1:${address.port}`)
    const objectKey = 'exports/scoped/cancel-test'
    const tooLarge = mode.endsWith('超限')
    using read = vi.spyOn(ReadableStreamDefaultReader.prototype, 'read')
    using release = vi.spyOn(ReadableStreamDefaultReader.prototype, 'releaseLock')
    const request: Effect.Effect<unknown, AppError> =
      mode === 'PUT'
        ? storage.putObject({ objectKey, mimeType: 'text/plain', body: Buffer.from('x') })
        : mode === 'HEAD'
          ? storage.headObject(objectKey)
          : storage.getObject(objectKey, tooLarge ? { maxBytes: 3 } : undefined)
    const fiber = yield* Effect.forkChild(request)
    const { response, url } = yield* Effect.promise(() => seen.promise)
    assert.strictEqual(url.split('?')[0], '/test-bucket/' + objectKey)
    if (mode === 'GET 读响应体') {
      yield* Effect.promise(() => vi.waitFor(() => assert.isAtLeast(read.mock.calls.length, 2)))
    }
    if (!tooLarge) {
      yield* Effect.forkChild(Fiber.interrupt(fiber))
    }
    const observed = yield* Effect.all([
      Fiber.await(fiber),
      Effect.promise(() => closed.promise),
    ]).pipe(
      Effect.timeoutOption(2_000),
      // 回归时也让屏蔽中断的请求退出，避免测试清理永远等待子 Fiber。
      Effect.ensuring(Effect.sync(() => response.end())),
    )
    assert.isTrue(Option.isSome(observed), '中断或超限后请求和连接均应结束')
    const [exit] = Option.getOrThrow(observed)
    if (tooLarge) {
      assert.strictEqual(Option.getOrThrow(Exit.findErrorOption(exit)).status, 422)
    } else {
      assert.isTrue(Exit.hasInterrupts(exit))
    }
    assert.strictEqual(
      release.mock.calls.length,
      mode === 'GET 读响应体' || mode === 'GET 实际长度超限' ? 1 : 0,
    )
  }),
)

it.live.each(['中断时返回', '中断后返回'])('S3 GET 回收忽略取消且%s的响应体一次', (mode) =>
  Effect.gen(function* () {
    const seen = Promise.withResolvers<void>()
    const body = new Readable()
    const response = Promise.withResolvers<{ Body: Readable }>()
    using destroy = vi.spyOn(body, 'destroy')
    const s3: { send: (command: GetObjectCommand) => Promise<unknown> } = S3Client.prototype
    using send = vi.spyOn(s3, 'send').mockImplementationOnce(() => {
      seen.resolve()
      return response.promise
    })
    const storage = yield* testS3('http://127.0.0.1:1')
    const fiber = yield* Effect.forkChild(storage.getObject('exports/scoped/late-body'))
    yield* Effect.promise(() => seen.promise)
    if (mode === '中断时返回') {
      response.resolve({ Body: body })
    }
    yield* Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true })
    const exit = yield* Fiber.await(fiber).pipe(
      Effect.timeoutOption(1_000),
      Effect.ensuring(Effect.sync(() => response.resolve({ Body: body }))),
    )
    assert.isTrue(Option.isSome(exit), '中断无需等待迟到的响应体')
    assert.isTrue(Exit.hasInterrupts(Option.getOrThrow(exit)))
    yield* Effect.promise(() => vi.waitFor(() => assert.isTrue(body.destroyed)))
    assert.strictEqual(destroy.mock.calls.length, 1)
    assert.strictEqual(send.mock.calls.length, 1)
  }),
)

it.effect('S3 预签名上传 URL 不签入空内容 CRC32 校验和参数', () =>
  Effect.gen(function* () {
    const example = yield* Effect.promise(() =>
      readFile(resolveWorkspacePath('.env.example'), 'utf8'),
    )
    const env = parseEnv({
      ...parseDotEnv(example),
      NODE_ENV: 'test',
      S3_ENDPOINT: 'https://s3.example.test',
      S3_BUCKET: 'test-bucket',
      S3_FORCE_PATH_STYLE: 'true',
    })
    yield* Effect.gen(function* () {
      const storage = yield* StorageService
      const signed = yield* storage.presignUpload({
        mimeType: 'text/plain',
        sizeBytes: 5,
      })
      const parsed = new URL(signed.uploadUrl)
      assert.isTrue(parsed.searchParams.has('X-Amz-Signature'))
      assert.isFalse(parsed.searchParams.has('x-amz-checksum-crc32'))
      assert.isFalse(parsed.searchParams.has('x-amz-sdk-checksum-algorithm'))
      assert.notInclude(signed.uploadUrl.toLowerCase(), 'x-amz-checksum-crc32')
      assert.notInclude(signed.uploadUrl.toLowerCase(), 'x-amz-sdk-checksum-algorithm')
      assert.notInclude(signed.uploadUrl, 'AAAAAA==')
    }).pipe(Effect.provide(StorageService.layerS3(env)))
  }),
)

it.effect('服务端写入默认生成 objects 键并可重新读取', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const body = new TextEncoder().encode('测试对象')
    const stored = yield* storage.putObject({ mimeType: 'text/plain', body })
    assert.match(stored.objectKey, /^objects\//)
    assert.deepStrictEqual(yield* storage.getObject(stored.objectKey), body)
  }).pipe(Effect.provide(storageLayerStub())),
)

it.effect('归档键支持多段扩展名并能读取写入的内容', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const objectKey = 'archives/audit-logs/2026/01/01/batch.jsonl.gz'
    const body = Buffer.from([0x1f, 0x8b])
    const stored = yield* storage.putObject({ objectKey, mimeType: 'application/gzip', body })
    assert.strictEqual(stored.objectKey, objectKey)
    assert.deepStrictEqual(yield* storage.getObject(objectKey), body)
  }).pipe(Effect.provide(storageLayerStub())),
)

it.effect.each([
  'archives/../uploads/x',
  'archives/a..b',
  '/archives/x',
  'archives/.hidden',
  'archives/file.',
  'archives/folder./x',
  'archives//file',
  'archives/folder/',
  'archives/%2e%2e/x',
  'uploads/file.gz',
  'avatars/file.gz',
  'exports/file.gz',
  'imports/file.gz',
  'objects/file.gz',
  'objects/../file',
])('对象存储拒绝非法对象键 %s', (objectKey) =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const error = yield* Effect.flip(
      storage.putObject({ objectKey, mimeType: 'application/gzip', body: new Uint8Array() }),
    )
    assert.strictEqual(error.code, 'UNPROCESSABLE_ENTITY')
  }).pipe(Effect.provide(storageLayerStub())),
)

it.effect('S3 预签名和读写绑定上传校验和、对象版本与 ETag', () =>
  Effect.gen(function* () {
    const objectKey = 'uploads/version-fixture'
    const checksumSha256 = 'a'.repeat(64)
    const checksumHeader = Buffer.from(checksumSha256, 'hex').toString('base64')
    const conditionalGet = Promise.withResolvers<{
      etag: string | undefined
      versionId: string | null
    }>()
    const deletedVersions = Promise.withResolvers<string>()
    const server = createServer((request, response) => {
      const query = new URL(request.url ?? '', 'http://127.0.0.1').searchParams
      if (request.method === 'DELETE') {
        response
          .writeHead(204, { 'x-amz-delete-marker': 'true', 'x-amz-version-id': 'marker-1' })
          .end()
        return
      }
      if (query.has('versions')) {
        response
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListVersionsResult><IsTruncated>false</IsTruncated>' +
              `<Version><Key>${objectKey}</Key><VersionId>version-1</VersionId></Version>` +
              `<Version><Key>${objectKey}-sibling</Key><VersionId>sibling-1</VersionId></Version>` +
              `<DeleteMarker><Key>${objectKey}</Key><VersionId>marker-1</VersionId></DeleteMarker>` +
              '</ListVersionsResult>',
          )
        return
      }
      if (request.method === 'POST' && query.has('delete')) {
        request.setEncoding('utf8')
        let body = ''
        request.on('data', (chunk: string) => {
          body += chunk
        })
        request.on('end', () => {
          deletedVersions.resolve(body)
          response.writeHead(200, { 'content-type': 'application/xml' }).end('<DeleteResult/>')
        })
        return
      }
      if (request.method === 'HEAD') {
        response
          .writeHead(200, {
            'content-length': '5',
            'content-type': 'text/plain',
            etag: '"first-etag"',
            'x-amz-version-id': 'version-1',
            'x-amz-checksum-sha256': checksumHeader,
          })
          .end()
        return
      }
      conditionalGet.resolve({
        etag: request.headers['if-match'],
        versionId: query.get('versionId'),
      })
      response
        .writeHead(412, { 'content-type': 'application/xml' })
        .end('<Error><Code>PreconditionFailed</Code></Error>')
    })
    yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const listening = once(server, 'listening')
        server.listen(0, '127.0.0.1')
        await listening
      }),
      () =>
        Effect.sync(() => {
          server.close()
          server.closeAllConnections()
        }),
    )
    const address = server.address()
    if (!address || typeof address === 'string') {
      return yield* Effect.die('缺少测试端口')
    }
    const example = yield* Effect.promise(() =>
      readFile(resolveWorkspacePath('.env.example'), 'utf8'),
    )
    const env = parseEnv({
      ...parseDotEnv(example),
      NODE_ENV: 'test',
      S3_ENDPOINT: `http://127.0.0.1:${address.port}`,
      S3_BUCKET: 'test-bucket',
      S3_FORCE_PATH_STYLE: 'true',
    })
    yield* Effect.gen(function* () {
      const storage = yield* StorageService
      const upload = yield* storage.presignUpload({
        mimeType: 'text/plain',
        sizeBytes: 5,
        checksumSha256,
      })
      assert.strictEqual(upload.headers['x-amz-checksum-sha256'], checksumHeader)
      assert.include(
        new URL(upload.uploadUrl).searchParams.get('X-Amz-SignedHeaders'),
        'x-amz-checksum-sha256',
      )
      assert.deepEqual(yield* storage.headObject(objectKey), {
        contentLength: 5,
        contentType: 'text/plain',
        etag: 'first-etag',
        versionId: 'version-1',
        checksumSha256,
      })
      const download = yield* storage.presignDownload({ objectKey, versionId: 'version-1' })
      assert.strictEqual(new URL(download.downloadUrl).searchParams.get('versionId'), 'version-1')
      const denied = yield* Effect.flip(
        storage.getObject(objectKey, {
          expectedEtag: '"first-etag"',
          expectedVersionId: 'version-1',
        }),
      )
      assert.strictEqual(denied.status, 409)
      assert.deepEqual(yield* Effect.promise(() => conditionalGet.promise), {
        etag: '"first-etag"',
        versionId: 'version-1',
      })
      yield* storage.deleteObject(objectKey, { purgeVersions: true })
      const deleteBody = yield* Effect.promise(() => deletedVersions.promise)
      assert.include(deleteBody, '<VersionId>version-1</VersionId>')
      assert.include(deleteBody, '<VersionId>marker-1</VersionId>')
      assert.notInclude(deleteBody, 'sibling-1')
    }).pipe(Effect.provide(StorageService.layerS3(env)))
  }),
)

it.effect('Stub 按指定版本读取覆盖前内容，回收后无法再访问历史版本', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const first = yield* storage.putObject({
      prefix: 'uploads',
      mimeType: 'text/plain',
      body: Buffer.from('first'),
    })
    yield* storage.putObject({
      objectKey: first.objectKey,
      mimeType: 'text/plain',
      body: Buffer.from('later'),
    })
    const options = {
      expectedEtag: first.etag ?? undefined,
      expectedVersionId: first.versionId ?? undefined,
    }
    assert.deepEqual(yield* storage.getObject(first.objectKey, options), Buffer.from('first'))
    yield* storage.deleteObject(first.objectKey, { purgeVersions: true })
    const denied = yield* Effect.flip(storage.getObject(first.objectKey, options))
    assert.strictEqual(denied.status, 409)
  }).pipe(Effect.provide(storageLayerStub())),
)

it.effect('创建删除标记失败只对明确回收的单个不可变版本直接删除', () =>
  Effect.gen(function* () {
    const storage = yield* testS3('http://127.0.0.1:1')
    const key = 'uploads/disk-full'
    const failure = { name: 'InternalError', $metadata: { httpStatusCode: 500 } }
    const latest = { Key: key, VersionId: 'v2', IsLatest: true }
    // 指定 Promise 重载，SDK 最后一条回调重载返回 void。
    const sdk: {
      send(command: ListObjectVersionsCommand | DeleteObjectsCommand): Promise<unknown>
    } = S3Client.prototype
    using send = vi.spyOn(sdk, 'send')
    send.mockRejectedValueOnce(failure)
    yield* Effect.flip(storage.deleteObject(key))
    assert.strictEqual(send.mock.calls.length, 1)
    send.mockRejectedValueOnce({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
    yield* Effect.flip(storage.deleteObject(key, { purgeVersions: true }))
    assert.strictEqual(send.mock.calls.length, 2)
    send.mockRejectedValueOnce(failure).mockResolvedValueOnce({
      Versions: [latest, { Key: key, VersionId: 'v1', IsLatest: false }],
    })
    yield* Effect.flip(storage.deleteObject(key, { purgeVersions: true }))
    assert.strictEqual(send.mock.calls.length, 4)
    send
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ Versions: [latest] })
      .mockResolvedValueOnce({})
    yield* storage.deleteObject(key, { purgeVersions: true })
    assert.strictEqual(send.mock.calls.length, 7)
    const command = send.mock.calls[6]?.[0]
    assert.ok(command instanceof DeleteObjectsCommand)
    assert.deepEqual(command.input, {
      Bucket: 'test-bucket',
      Delete: { Objects: [{ Key: key, VersionId: 'v2' }], Quiet: true },
    })
  }),
)
