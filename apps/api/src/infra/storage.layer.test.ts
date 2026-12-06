import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'

import { resolveWorkspacePath } from '#shared/workspace-path'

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

it.effect('归档键支持多段扩展名并能读取写入的内容', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const objectKey = 'archives/audit-logs/2026/01/01/batch.jsonl.gz'
    const body = Buffer.from([0x1f, 0x8b])
    const stored = yield* storage.putObject({ objectKey, mimeType: 'application/gzip', body })
    assert.strictEqual(stored.objectKey, objectKey)
    assert.deepStrictEqual(yield* storage.getObject(objectKey), body)
  }).pipe(Effect.provide(StorageService.layerStub())),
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
])('对象存储拒绝非法对象键 %s', (objectKey) =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const error = yield* Effect.flip(
      storage.putObject({ objectKey, mimeType: 'application/gzip', body: new Uint8Array() }),
    )
    assert.strictEqual(error.code, 'UNPROCESSABLE_ENTITY')
  }).pipe(Effect.provide(StorageService.layerStub())),
)
