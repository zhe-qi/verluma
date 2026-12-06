// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { createAiCapabilities as create_auditLogs_aiCapabilities } from '#features/audit-logs/ai'
import { createAiCapabilities as create_dashboard_aiCapabilities } from '#features/dashboard/ai'
import { createAiCapabilities as create_departments_aiCapabilities } from '#features/departments/ai'
import { createAiCapabilities as create_dicts_aiCapabilities } from '#features/dicts/ai'
import { createAiCapabilities as create_exports_aiCapabilities } from '#features/exports/ai'
import { createAiCapabilities as create_notices_aiCapabilities } from '#features/notices/ai'
import { createAiCapabilities as create_ops_aiCapabilities } from '#features/ops/ai'
import { createAiCapabilities as create_params_aiCapabilities } from '#features/params/ai'
import { createAiCapabilities as create_roles_aiCapabilities } from '#features/roles/ai'
import { createAiCapabilities as create_users_aiCapabilities } from '#features/users/ai'

export function createFeatureAiCapabilities() {
  return [
    create_auditLogs_aiCapabilities(),
    create_dashboard_aiCapabilities(),
    create_departments_aiCapabilities(),
    create_dicts_aiCapabilities(),
    create_exports_aiCapabilities(),
    create_notices_aiCapabilities(),
    create_ops_aiCapabilities(),
    create_params_aiCapabilities(),
    create_roles_aiCapabilities(),
    create_users_aiCapabilities(),
  ] as const
}
