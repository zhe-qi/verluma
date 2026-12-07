import { assert, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import { StorageService } from '#infra/storage.layer'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { storageLayerStub } from '#testing/stubs/index'

import { compensateUnregisteredObject } from './service.ts'
import { collectStaleStorageObjects } from './tasks.ts'

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
})
afterAll(async () => {
  await harness.close()
})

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
