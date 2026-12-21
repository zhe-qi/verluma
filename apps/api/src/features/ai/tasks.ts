import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { z } from 'zod'

import { defineEffectTask, defineTaskDescriptor } from '#infra/hatchet.layer'

import { cleanupExpiredAiConversations } from './service.ts'

const retentionTask = defineTaskDescriptor(
  'system.ai.cleanup-retention',
  z.record(z.string(), z.json()),
)

export function createTasks() {
  return [
    defineEffectTask({
      ...retentionTask,
      description: '按保留天数分批清理过期 AI 任务、会话与关联明细',
      retries: 1,
      executionTimeout: '300s',
      onCrons: ['15 3 * * *'],
      concurrency: {
        expression: "'ai-conversation-cleanup'",
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      isIdle: (result) => result.deletedCount === 0,
      run: () => cleanupExpiredAiConversations(),
    }),
  ] as const
}
