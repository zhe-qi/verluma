import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Effect } from 'effect'
import { z } from 'zod'

import { defineEffectTask } from '#infra/hatchet.layer'
import { deleteExpiredBatch, drainCleanupBatches } from '#shared/batch-cleanup'
import { currentInstant } from '#shared/current-instant'
import { userNotifications } from '@verluma/db/schema'

const NOTIFICATION_RETENTION_HOURS = 90 * 24

export function createTasks() {
  return [
    defineEffectTask({
      name: 'system.notifications.cleanup-expired',
      inputSchema: z.record(z.string(), z.json()),
      description: '分批清理超过保留期限的个人站内信',
      onCrons: ['30 3 * * *'],
      retries: 1,
      executionTimeout: '300s',
      concurrency: {
        expression: "'notifications-expired-cleanup'",
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      isIdle: (result) => result.notifications === 0,
      run: Effect.fnUntraced(function* () {
        const now = yield* currentInstant
        const cutoff = now.subtract({ hours: NOTIFICATION_RETENTION_HOURS })
        const deleted = yield* drainCleanupBatches((limit) =>
          deleteExpiredBatch(userNotifications, userNotifications.createdAt, cutoff, limit),
        )
        return { notifications: deleted }
      }),
    }),
  ] as const
}
