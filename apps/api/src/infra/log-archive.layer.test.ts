import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import { assert, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { vi } from 'vitest'

import { appError } from '#shared/errors'
import { logArchiveLayerStub, storageLayerStub } from '#testing/stubs/index'

import {
  LogArchiveService,
  type LogArchiveAdapter,
  type LogArchiveBatch,
} from './log-archive.layer.ts'
import { StorageService } from './storage.layer.ts'

const decompress = promisify(gunzip)
const batch: LogArchiveBatch = {
  category: 'audit-logs',
  records: [
    { id: 'a', detail: '第一行\n第二行' },
    { id: 'b', changes: { active: true } },
  ],
  archivedAt: Temporal.Instant.from('2026-01-02T00:30:00+08:00'),
}

function s3TestLayer() {
  return LogArchiveService.layerS3.pipe(Layer.provideMerge(storageLayerStub()))
}

it.effect.each(['audit-logs', 'login-logs'] as const)(
  '按 UTC 日期归档 %s 并逐行还原记录',
  (category) =>
    Effect.gen(function* () {
      const archive = yield* LogArchiveService
      const storage = yield* StorageService
      const receipt = yield* archive.archiveBatch({ ...batch, category })
      assert.isTrue(archive.enabled)
      assert.isNotNull(receipt)
      const prefix = `archives/${category}/2026/01/01/${batch.archivedAt.epochMilliseconds}-`
      assert.isTrue(receipt.location.startsWith(prefix))
      assert.match(
        receipt.location.slice(prefix.length),
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jsonl\.gz$/,
      )
      assert.strictEqual(receipt.recordCount, batch.records.length)
      assert.strictEqual(
        (yield* storage.headObject(receipt.location))?.contentType,
        'application/gzip',
      )
      const bytes = yield* storage.getObject(receipt.location)
      assert.isNotNull(bytes)
      assert.strictEqual(receipt.sizeBytes, bytes.byteLength)
      const lines = (yield* Effect.promise(() => decompress(bytes))).toString('utf8').split('\n')
      assert.strictEqual(lines.pop(), '')
      assert.deepStrictEqual(
        lines.map((line) => JSON.parse(line)),
        [...batch.records],
      )
    }).pipe(Effect.provide(s3TestLayer())),
)

it.effect('空批次返回 null 并跳过对象写入', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const put = vi.spyOn(storage, 'putObject')
    const archive = yield* LogArchiveService
    assert.isNull(yield* archive.archiveBatch({ ...batch, records: [] }))
    assert.strictEqual(put.mock.calls.length, 0)
  }).pipe(Effect.provide(s3TestLayer())),
)

it.effect('禁用归档时非空批次也返回 null', () =>
  Effect.gen(function* () {
    const archive = yield* LogArchiveService
    assert.isFalse(archive.enabled)
    assert.isNull(yield* archive.archiveBatch(batch))
  }).pipe(Effect.provide(LogArchiveService.layerDisabled)),
)

it.effect('自定义适配器接收批次并返回外部位置', () => {
  const receipt = { location: 'external://audit-logs/1', recordCount: 2, sizeBytes: 100 }
  const write = vi.fn<LogArchiveAdapter['archiveBatch']>(() => Effect.succeed(receipt))
  return Effect.gen(function* () {
    const archive = yield* LogArchiveService
    assert.isTrue(archive.enabled)
    assert.strictEqual(yield* archive.archiveBatch(batch), receipt)
    assert.deepStrictEqual(write.mock.calls, [[batch]])
  }).pipe(Effect.provide(LogArchiveService.layerAdapter({ name: 'external', archiveBatch: write })))
})

it.effect('自定义适配器写入失败时透传原始错误', () => {
  const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: '外部归档写入失败' })
  const layer = LogArchiveService.layerAdapter({
    name: 'external',
    archiveBatch: () => Effect.fail(failure),
  })
  return Effect.gen(function* () {
    const archive = yield* LogArchiveService
    assert.strictEqual(yield* Effect.flip(archive.archiveBatch(batch)), failure)
  }).pipe(Effect.provide(layer))
})

it.effect.each([
  { label: 'BigInt 字段', record: { value: 1n } },
  { label: '无 JSON 表示的记录', record: { toJSON: () => undefined } },
])('S3 遇到 $label 时返回应用错误并跳过对象写入', ({ record }) =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const put = vi.spyOn(storage, 'putObject')
    const archive = yield* LogArchiveService
    const error = yield* Effect.flip(archive.archiveBatch({ ...batch, records: [record] }))
    assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
    assert.instanceOf(error.cause, TypeError)
    assert.strictEqual(put.mock.calls.length, 0)
  }).pipe(Effect.provide(s3TestLayer())),
)

it.effect('S3 写入失败时透传存储错误', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const failure = appError('INTERNAL_SERVER_ERROR', undefined, { why: '写入对象存储失败' })
    vi.spyOn(storage, 'putObject').mockReturnValue(Effect.fail(failure))
    const archive = yield* LogArchiveService
    assert.strictEqual(yield* Effect.flip(archive.archiveBatch(batch)), failure)
  }).pipe(Effect.provide(s3TestLayer())),
)

it.effect('测试适配器只捕获实际归档的批次', () => {
  const captured: LogArchiveBatch[] = []
  return Effect.gen(function* () {
    const archive = yield* LogArchiveService
    const receipt = yield* archive.archiveBatch(batch)
    assert.isNotNull(receipt)
    assert.strictEqual(receipt.recordCount, batch.records.length)
    assert.isNull(yield* archive.archiveBatch({ ...batch, records: [] }))
    assert.deepStrictEqual(captured, [batch])
  }).pipe(Effect.provide(logArchiveLayerStub(captured)))
})
