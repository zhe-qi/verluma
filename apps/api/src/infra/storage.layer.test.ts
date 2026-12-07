import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'

import { resolveWorkspacePath } from '#shared/workspace-path'
import { storageLayerStub } from '#testing/stubs/index'

import { parseEnv } from './env.ts'
import { StorageService } from './storage.layer.ts'

it.effect('S3 上传中断及下载长度超限时在适配器释放前关闭各自的 HTTP 流', () =>
  Effect.gen(function* () {
    const putSeen = Promise.withResolvers<string>()
    const putClosed = Promise.withResolvers<void>()
    const getClosed = Promise.withResolvers<void>()
    const server = createServer((request, response) => {
      if (request.method === 'PUT') {
        response.once('close', putClosed.resolve)
        putSeen.resolve(request.url ?? '')
      } else {
        response.once('close', getClosed.resolve)
        response.writeHead(200, { 'content-length': '100' })
        // 保持响应未结束，只有读取方主动销毁或取消才能触发 close。
        response.write('x')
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
      const objectKey = 'exports/scoped/cancel-test'
      const upload = yield* Effect.forkChild(
        storage.putObject({
          objectKey,
          mimeType: 'text/plain',
          body: Buffer.from('x'),
        }),
      )
      assert.strictEqual(
        (yield* Effect.promise(() => putSeen.promise)).split('?')[0],
        '/test-bucket/' + objectKey,
      )
      yield* Fiber.interrupt(upload)
      yield* Effect.promise(() => putClosed.promise)

      const error = yield* Effect.flip(storage.getObject(objectKey, { maxBytes: 3 }))
      assert.strictEqual(error.status, 422)
      yield* Effect.promise(() => getClosed.promise)
    }).pipe(Effect.provide(StorageService.layerS3(env)))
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
