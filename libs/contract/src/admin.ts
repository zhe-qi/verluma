import { auditLogsContracts } from './domains/system/audit-logs/index.ts'
import { authContracts } from './domains/system/auth/index.ts'
import { dashboardContracts } from './domains/system/dashboard/index.ts'
import { departmentsContracts } from './domains/system/departments/index.ts'
import { dictsContracts } from './domains/system/dicts/index.ts'
import { exportsContracts } from './domains/system/exports/index.ts'
import { importsContracts } from './domains/system/imports/index.ts'
import { noticesContracts } from './domains/system/notices/index.ts'
import { notificationsContracts } from './domains/system/notifications/index.ts'
import { opsContracts } from './domains/system/ops/index.ts'
import { paramsContracts } from './domains/system/params/index.ts'
import { resourcesContracts } from './domains/system/resources/index.ts'
import { rolesContracts } from './domains/system/roles/index.ts'
import { sessionsContracts } from './domains/system/sessions/index.ts'
import { usersContracts } from './domains/system/users/index.ts'

/**
 * 管理端契约聚合：从各业务域的 `admin` 子契约按路由 key 组装。
 * 新增业务域时直接放在 `domains/<domain>/`（模板内置管理域收纳在 `domains/system/`），再在此处挂一个 key。
 */
export const adminContract = {
  auth: authContracts.admin,
  dashboard: dashboardContracts.admin,
  dicts: dictsContracts.admin,
  params: paramsContracts.admin,
  resources: resourcesContracts.admin,
  departments: departmentsContracts.admin,
  roles: rolesContracts.admin,
  users: usersContracts.admin,
  sessions: sessionsContracts.admin,
  auditLogs: auditLogsContracts.admin,
  exports: exportsContracts.admin,
  imports: importsContracts.admin,
  notices: noticesContracts.admin,
  notifications: notificationsContracts.admin,
  ops: opsContracts.admin,
}

export type AdminContract = typeof adminContract
