import { RetryAfterError } from '@hatchet-dev/typescript-sdk/v1'
import { Effect } from 'effect'
import { z } from 'zod'

import {
  defineEffectTask,
  defineTaskDescriptor,
  isRetryableTaskFailure,
} from '#infra/hatchet.layer'
import { UuidSchema } from '@verluma/contract'

import { executeContextBuild } from './provisioning.ts'

export const contextBuildTask = defineTaskDescriptor(
  'context-engine.build',
  z.strictObject({
    workspaceId: UuidSchema,
    buildId: UuidSchema,
    outboxEventId: UuidSchema.optional(),
  }),
)

const retries = 3

export function createTasks() {
  return [
    defineEffectTask({
      ...contextBuildTask,
      outbox: true,
      enabled: (env) => Boolean(env.CONTEXT_DATABASE_URL && env.CONTEXT_DATABASE_ROLES),
      description: '解析上下文文档，核对原文和索引回执后发布',
      retries,
      run: (input, ctx) =>
        executeContextBuild(input, ctx.attempt > retries).pipe(
          // 上次领取可能已提交但确认丢失。下一次投递要覆盖数据库的一分钟租期。
          Effect.mapError((error) =>
            ctx.attempt <= retries && isRetryableTaskFailure(error)
              ? new RetryAfterError('上下文构建暂未完成，等待重试', { after: '61s' })
              : error,
          ),
        ),
    }),
  ] as const
}
