import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Effect } from 'effect'
import { z } from 'zod'

import { defineEffectTask, defineTaskDescriptor } from '#infra/hatchet.layer'
import { currentInstant } from '#shared/current-instant'

import { deleteExpiredImportJobsBatchRepo } from './repo.ts'
import {
  IMPORT_PROCESS_TASK_DESC,
  IMPORT_RECONCILE_TASK_DESC,
  executeImportJob,
  reconcileStaleImportJobs,
} from './service.ts'

const cleanupTask = defineTaskDescriptor(
  'system.imports.cleanup-expired-jobs',
  z.record(z.string(), z.json()),
)

const cleanupExpiredJobs = Effect.fn('imports.cleanupExpiredJobs')(function* () {
  const now = yield* currentInstant
  const cutoff = now.subtract({ hours: 90 * 24 })
  const batchLimit = 500
  let total = 0
  for (let batch = 0; batch < 20; batch += 1) {
    const deleted = yield* deleteExpiredImportJobsBatchRepo(cutoff, now, batchLimit)
    total += deleted
    if (deleted < batchLimit) {
      break
    }
  }
  return { importJobs: total }
})

/**
 * 异步用户导入 Hatchet 任务定义：由 Worker 执行，自动接管 Zod 输入校验、WideEvent、重试分类与 AbortSignal。
 */
export function createTasks() {
  const processTask = defineEffectTask({
    ...IMPORT_PROCESS_TASK_DESC,
    outbox: true,
    description: '异步逐行解析用户导入源文件写入数据库并生成脱敏错误报告',
    // 逐行事务已提交部分数据后整批重跑会重复写入，故禁止 Hatchet 自动重试；失败任务由用户重新发起
    retries: 0,
    executionTimeout: '300s',
    run: (input) => executeImportJob(input.importJobId),
  })

  const reconcileTask = defineEffectTask({
    ...IMPORT_RECONCILE_TASK_DESC,
    description: '定时巡检超时 pending / 卡死 running 导入任务并兜底重派发或标记失败',
    retries: 1,
    executionTimeout: '60s',
    onCrons: ['*/5 * * * *'],
    run: () => reconcileStaleImportJobs(),
  })

  const cleanupExpiredJobsTask = defineEffectTask({
    ...cleanupTask,
    description: '分批清理过期导入终态任务及其产物',
    onCrons: ['30 3 * * *'],
    retries: 1,
    executionTimeout: '300s',
    concurrency: {
      expression: "'imports-expired-jobs-cleanup'",
      maxRuns: 1,
      limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
    },
    run: () => cleanupExpiredJobs(),
  })

  return [processTask, reconcileTask, cleanupExpiredJobsTask] as const
}
