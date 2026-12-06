import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Effect } from 'effect'
import { z } from 'zod'

import { defineEffectTask, defineTaskDescriptor } from '#infra/hatchet.layer'
import { StorageService } from '#infra/storage.layer'
import { currentInstant } from '#shared/current-instant'

import {
  claimDueStorageDeletesRepo,
  deleteStorageQueueByKeyRepo,
  markStorageDeleteRetryRepo,
  reapOrphanPendingResourcesRepo,
} from './repo.ts'

export const deleteQueuedObjectImmediately = Effect.fnUntraced(function* (objectKey: string) {
  const storage = yield* StorageService
  yield* storage.deleteObject(objectKey, { purgeVersions: true }).pipe(
    Effect.andThen(deleteStorageQueueByKeyRepo(objectKey)),
    Effect.catch((error) =>
      Effect.logWarning('对象即时删除失败，保留删除队列记录', { code: error.code }),
    ),
  )
})

export const collectStaleStorageObjects = Effect.fn('resources.collectStaleStorageObjects')(
  function* (limit = 50) {
    const now = yield* currentInstant
    const reaped = yield* reapOrphanPendingResourcesRepo(now.subtract({ hours: 24 }), limit)
    const claims = yield* claimDueStorageDeletesRepo(limit)
    const storage = yield* StorageService
    yield* Effect.forEach(
      claims,
      (claim) =>
        storage.deleteObject(claim.objectKey, { purgeVersions: true }).pipe(
          Effect.matchEffect({
            onSuccess: () => deleteStorageQueueByKeyRepo(claim.objectKey, claim),
            onFailure: (error) => markStorageDeleteRetryRepo(claim, error.code),
          }),
        ),
      { concurrency: 5, discard: true },
    )
    return { reaped: reaped.length, processed: claims.length }
  },
)

const cleanupTask = defineTaskDescriptor('system.resources.cleanup', z.record(z.string(), z.json()))

export function createTasks() {
  return [
    defineEffectTask({
      ...cleanupTask,
      description: '重试删除对象，回收过期未确认的通用上传',
      retries: 1,
      executionTimeout: '120s',
      onCrons: ['*/5 * * * *'],
      concurrency: {
        expression: "'resource-storage-cleanup'",
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      run: () => collectStaleStorageObjects(),
    }),
  ] as const
}
