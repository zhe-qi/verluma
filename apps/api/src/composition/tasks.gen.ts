// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { createTasks as create_ai_tasks } from '#features/ai/tasks'
import { createTasks as create_auditLogs_tasks } from '#features/audit-logs/tasks'
import { createTasks as create_exports_tasks } from '#features/exports/tasks'
import { createTasks as create_imports_tasks } from '#features/imports/tasks'
import { createTasks as create_notifications_tasks } from '#features/notifications/tasks'
import { createTasks as create_resources_tasks } from '#features/resources/tasks'
import { createTasks as create_sessions_tasks } from '#features/sessions/tasks'

export function createFeatureHatchetTasks() {
  return [
    ...create_ai_tasks(),
    ...create_auditLogs_tasks(),
    ...create_exports_tasks(),
    ...create_imports_tasks(),
    ...create_notifications_tasks(),
    ...create_resources_tasks(),
    ...create_sessions_tasks(),
  ] as const
}
