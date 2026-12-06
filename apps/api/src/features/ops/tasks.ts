import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { z } from 'zod'

import { defineEffectTask, defineTaskDescriptor } from '#infra/hatchet.layer'

import { cleanupExpiredOpsRecords } from './service.ts'

const cleanupTask = defineTaskDescriptor(
  'system.ops.cleanup-expired-records',
  z.record(z.string(), z.json()),
)

export function createTasks() {
  return [
    defineEffectTask({
      ...cleanupTask,
      description: '分批清理过期会话、验证码、幂等记录、回调、站内信和导入导出任务',
      onCrons: ['30 3 * * *'],
      retries: 1,
      executionTimeout: '300s',
      concurrency: {
        expression: "'ops-expired-records-cleanup'",
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      run: () => cleanupExpiredOpsRecords(),
    }),
  ] as const
}
