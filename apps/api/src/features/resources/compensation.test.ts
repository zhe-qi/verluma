import { assert, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll } from 'vitest'

import { StorageService } from '#infra/storage.layer'
import { currentInstant } from '#shared/current-instant'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { storageLayerStub } from '#testing/stubs/index'

import { enqueueStorageDeleteRepo } from './repo.ts'
import { compensateUnregisteredObject } from './service.ts'
import { collectStaleStorageObjects, deleteQueuedObjectImmediately } from './tasks.ts'

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
})
afterAll(async () => {
  await harness.close()
})

it.effect('即时删除的响应跨过上传到期时间时，巡检仍能回收期间到达的文件', () =>
  Effect.gen(function* () {
    const storage = yield* StorageService
    const file = { mimeType: 'text/plain', body: Buffer.from('fixture') }
    const { objectKey } = yield* storage.putObject(file)
    yield* enqueueStorageDeleteRepo({
      objectKey,
      reason: 'resource_removed',
      resourceId: null,
      nextRetryAt: (yield* currentInstant).add({ seconds: 1 }),
    })
    // 第一次删除已生效，仍在有效期内的上传完成，随后才收到删除响应。
    yield* deleteQueuedObjectImmediately(objectKey).pipe(
      Effect.provideService(StorageService, {
        ...storage,
        deleteObject: (key, options) =>
          storage
            .deleteObject(key, options)
            .pipe(
              Effect.andThen(storage.putObject({ ...file, objectKey })),
              Effect.andThen(TestClock.adjust('1 second')),
            ),
      }),
    )
    assert.isNotNull(yield* storage.headObject(objectKey))
    assert.strictEqual((yield* collectStaleStorageObjects()).processed, 1)
    assert.isNull(yield* storage.headObject(objectKey))
    assert.strictEqual((yield* collectStaleStorageObjects()).processed, 0)
  }).pipe(Effect.provide(Layer.mergeAll(harness.dbLayer, storageLayerStub()))),
)

it.effect('未登记对象的补偿删除失败后，巡检通过持久队列重试并回收对象', () => {
  let failDelete = true
  return Effect.gen(function* () {
    const storage = yield* StorageService
    const { objectKey } = yield* storage.putObject({
      body: Buffer.from('fixture'),
      mimeType: 'text/plain',
    })
    yield* compensateUnregisteredObject(objectKey)
    assert.isNotNull(yield* storage.headObject(objectKey))
    failDelete = false
    const collected = yield* collectStaleStorageObjects()
    assert.strictEqual(collected.processed, 1)
    assert.isNull(yield* storage.headObject(objectKey))
    assert.strictEqual((yield* collectStaleStorageObjects()).processed, 0)
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        harness.dbLayer,
        storageLayerStub(undefined, { shouldFailDelete: () => failDelete }),
      ),
    ),
  )
})
