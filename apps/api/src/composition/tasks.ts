import { createAuditHatchetTasks } from '../features/system/audit-logs/index.ts'
import { createExportHatchetTasks } from '../features/system/exports/index.ts'
import { createImportHatchetTasks } from '../features/system/imports/index.ts'
import { createWebhookHatchetTasks } from '../infra/webhook.layer.ts'

/** 汇总所有注册到 Hatchet Worker 的 Effect 任务 */
export function createAppHatchetTasks() {
  return [
    ...createWebhookHatchetTasks(),
    ...createExportHatchetTasks(),
    ...createAuditHatchetTasks(),
    ...createImportHatchetTasks(),
  ] as const
}
