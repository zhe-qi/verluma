import { defineEffectTask } from '#infra/hatchet.layer'

import {
  IMPORT_PROCESS_TASK_DESC,
  IMPORT_RECONCILE_TASK_DESC,
  executeImportJob,
  reconcileStaleImportJobs,
} from './service.ts'

/**
 * 异步用户导入 Hatchet 任务定义：由 Worker 执行，自动接管 Zod 输入校验、WideEvent、重试分类与 AbortSignal。
 */
export function createImportHatchetTasks() {
  const processTask = defineEffectTask({
    ...IMPORT_PROCESS_TASK_DESC,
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

  return [processTask, reconcileTask] as const
}
