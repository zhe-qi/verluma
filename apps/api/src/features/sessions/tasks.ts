import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Effect } from 'effect'
import { z } from 'zod'

import { defineEffectTask } from '#infra/hatchet.layer'
import { cleanupExpiredWebhookEvents } from '#infra/webhook.layer'
import { deleteExpiredBatch, drainCleanupBatches } from '#shared/batch-cleanup'
import { currentInstant } from '#shared/current-instant'
import { idempotencyKeys, sessions, verifications } from '@verluma/db/schema'

const cleanupOptions = {
  inputSchema: z.record(z.string(), z.json()),
  onCrons: ['30 3 * * *'],
  retries: 1,
  executionTimeout: '300s',
  concurrency: {
    expression: "'core-expired-records-cleanup'",
    maxRuns: 1,
    limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
  },
} as const

/** 会话模块随核心安装，幂等键和 Webhook 载荷清理随核心任务注册。 */
export function createTasks() {
  const sessionCleanup = defineEffectTask({
    ...cleanupOptions,
    name: 'system.sessions.cleanup-expired',
    description: '分批清理过期会话和验证码',
    run: Effect.fnUntraced(function* () {
      const now = yield* currentInstant
      const sessionCount = yield* drainCleanupBatches((limit) =>
        deleteExpiredBatch(sessions, sessions.expiresAt, now, limit),
      )
      const verificationCount = yield* drainCleanupBatches((limit) =>
        deleteExpiredBatch(verifications, verifications.expiresAt, now, limit),
      )
      return { sessions: sessionCount, verifications: verificationCount }
    }),
  })

  const idempotencyCleanup = defineEffectTask({
    ...cleanupOptions,
    name: 'system.idempotency.cleanup-expired',
    description: '分批清理过期幂等键',
    run: Effect.fnUntraced(function* () {
      const now = yield* currentInstant
      const deleted = yield* drainCleanupBatches((limit) =>
        deleteExpiredBatch(idempotencyKeys, idempotencyKeys.expiresAt, now, limit),
      )
      return { idempotencyKeys: deleted }
    }),
  })

  const webhookCleanup = defineEffectTask({
    ...cleanupOptions,
    name: 'webhook.cleanup-expired',
    description: '分批清理过期的 Webhook 终态载荷，保留持久去重记录',
    run: Effect.fnUntraced(function* () {
      const now = yield* currentInstant
      const deleted = yield* drainCleanupBatches((limit) => cleanupExpiredWebhookEvents(now, limit))
      return { webhookEvents: deleted }
    }),
  })

  return [sessionCleanup, idempotencyCleanup, webhookCleanup] as const
}
