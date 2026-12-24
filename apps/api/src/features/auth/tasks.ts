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

/** 核心过期记录清理任务（验证码、幂等键、Webhook 终态载荷、登录会话）。 */
export function createTasks() {
  const verificationCleanup = defineEffectTask({
    ...cleanupOptions,
    name: 'system.verifications.cleanup-expired',
    description: '分批清理过期验证码',
    isIdle: (result) => result.verifications === 0,
    run: Effect.fnUntraced(function* () {
      const now = yield* currentInstant
      const verificationCount = yield* drainCleanupBatches((limit) =>
        deleteExpiredBatch(verifications, verifications.expiresAt, now, limit),
      )
      return { verifications: verificationCount }
    }),
  })

  const idempotencyCleanup = defineEffectTask({
    ...cleanupOptions,
    name: 'system.idempotency.cleanup-expired',
    description: '分批清理过期幂等键',
    isIdle: (result) => result.idempotencyKeys === 0,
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
    isIdle: (result) => result.webhookEvents === 0,
    run: Effect.fnUntraced(function* () {
      const now = yield* currentInstant
      const deleted = yield* drainCleanupBatches((limit) => cleanupExpiredWebhookEvents(now, limit))
      return { webhookEvents: deleted }
    }),
  })

  const sessionCleanup = defineEffectTask({
    ...cleanupOptions,
    name: 'system.sessions.cleanup-expired',
    description: '分批清理过期登录会话和设备绑定',
    isIdle: (result) => result.sessions === 0,
    run: Effect.fnUntraced(function* () {
      const now = yield* currentInstant
      const deleted = yield* drainCleanupBatches((limit) =>
        deleteExpiredBatch(sessions, sessions.expiresAt, now, limit),
      )
      return { sessions: deleted }
    }),
  })

  return [verificationCleanup, idempotencyCleanup, webhookCleanup, sessionCleanup] as const
}
