// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { createTasks as create_ai_tasks } from '#features/ai/tasks'
import { createTasks as create_auditLogs_tasks } from '#features/audit-logs/tasks'
import { createTasks as create_exports_tasks } from '#features/exports/tasks'
import { createTasks as create_imports_tasks } from '#features/imports/tasks'
import { createTasks as create_ops_tasks } from '#features/ops/tasks'
import { createTasks as create_resources_tasks } from '#features/resources/tasks'

export function createFeatureHatchetTasks() {
  return [
    ...create_ai_tasks(),
    ...create_auditLogs_tasks(),
    ...create_exports_tasks(),
    ...create_imports_tasks(),
    ...create_ops_tasks(),
    ...create_resources_tasks(),
  ] as const
}
