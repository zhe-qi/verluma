import { defineEffectTask } from '#infra/hatchet.layer'

import {
  A2A_EXPORT_GENERATE_CSV_TASK_DESC,
  EXPORT_GENERATE_CSV_TASK_DESC,
  EXPORT_RECONCILE_TASK_DESC,
  executeExportCsvJob,
  reconcileStaleExportJobs,
} from './service.ts'

const EXPORT_RETRIES = 2

/**
 * 异步 CSV 导出 Hatchet 任务定义：由 Worker 执行，自动接管 Zod 输入校验、WideEvent、重试分类与 AbortSignal。
 */
export function createExportHatchetTasks() {
  const generateCsvTask = defineEffectTask({
    ...EXPORT_GENERATE_CSV_TASK_DESC,
    description: '异步生成 UTF-8 BOM CSV 并上传私有 S3 后通过 SSE 推送完成通知',
    retries: EXPORT_RETRIES,
    executionTimeout: '120s',
    run: (input, ctx) => executeExportCsvJob(input.exportJobId, ctx.attempt <= EXPORT_RETRIES),
  })

  const reconcileTask = defineEffectTask({
    ...EXPORT_RECONCILE_TASK_DESC,
    description: '定时巡检超时 pending / 卡死 running 导出任务并兜底重派发或标记失败',
    retries: 1,
    executionTimeout: '60s',
    onCrons: ['*/5 * * * *'],
    run: () => reconcileStaleExportJobs(),
  })

  const generateA2aCsvTask = defineEffectTask({
    ...A2A_EXPORT_GENERATE_CSV_TASK_DESC,
    description: '为 A2A 生成 CSV，任务失败后保留终态',
    retries: 0,
    executionTimeout: '120s',
    run: (input) => executeExportCsvJob(input.exportJobId),
  })
  return [generateCsvTask, reconcileTask, generateA2aCsvTask] as const
}
