import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Effect } from 'effect'
import { z } from 'zod'

import { defineEffectTask, defineTaskDescriptor } from '#infra/hatchet.layer'
import { fileTaskOptions } from '#infra/transfer-policy'
import { currentInstant } from '#shared/current-instant'

import { deleteExpiredExportJobsBatchRepo } from './repo.ts'
import {
  A2A_EXPORT_FILE_TASK_DESC,
  EXPORT_FILE_TASK_DESC,
  EXPORT_RECONCILE_TASK_DESC,
  executeExportJob,
  reconcileStaleExportJobs,
} from './service.ts'

const EXPORT_RETRIES = 2

const cleanupTask = defineTaskDescriptor(
  'system.exports.cleanup-expired-jobs',
  z.record(z.string(), z.json()),
)

const cleanupExpiredJobs = Effect.fn('exports.cleanupExpiredJobs')(function* () {
  const now = yield* currentInstant
  const cutoff = now.subtract({ hours: 90 * 24 })
  const batchLimit = 500
  let total = 0
  for (let batch = 0; batch < 20; batch += 1) {
    const deleted = yield* deleteExpiredExportJobsBatchRepo(cutoff, now, batchLimit)
    total += deleted
    if (deleted < batchLimit) {
      break
    }
  }
  return { exportJobs: total }
})

/**
 * 异步表格导出 Hatchet 任务定义：由 Worker 执行，自动接管 Zod 输入校验、WideEvent、重试分类与 AbortSignal。
 */
export function createTasks() {
  const generateFileTask = defineEffectTask({
    ...EXPORT_FILE_TASK_DESC,
    outbox: true,
    description: '异步生成表格并上传私有 S3 后通过 SSE 推送完成通知',
    retries: EXPORT_RETRIES,
    ...fileTaskOptions('exports'),
    run: (input, ctx) => executeExportJob(input, ctx.runId, ctx.attempt <= EXPORT_RETRIES),
  })

  const reconcileTask = defineEffectTask({
    ...EXPORT_RECONCILE_TASK_DESC,
    description: '定时巡检超时 pending / 卡死 running 导出任务并兜底重派发或标记失败',
    retries: 1,
    executionTimeout: '60s',
    onCrons: ['* * * * *'],
    run: () => reconcileStaleExportJobs(),
  })

  const generateA2aFileTask = defineEffectTask({
    ...A2A_EXPORT_FILE_TASK_DESC,
    outbox: true,
    description: '为 A2A 生成 CSV，任务失败后保留终态',
    retries: 0,
    ...fileTaskOptions('exports'),
    run: (input, ctx) => executeExportJob(input, ctx.runId),
  })
  const cleanupExpiredJobsTask = defineEffectTask({
    ...cleanupTask,
    description: '分批清理过期导出终态任务及其产物',
    onCrons: ['30 3 * * *'],
    retries: 1,
    executionTimeout: '300s',
    concurrency: {
      expression: "'exports-expired-jobs-cleanup'",
      maxRuns: 1,
      limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
    },
    isIdle: (result) => result.exportJobs === 0,
    run: () => cleanupExpiredJobs(),
  })

  return [generateFileTask, reconcileTask, generateA2aFileTask, cleanupExpiredJobsTask] as const
}
