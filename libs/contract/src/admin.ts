import { auditLogsContracts } from './domains/audit-logs/index.ts'
import { authContracts } from './domains/auth/index.ts'
import { dashboardContracts } from './domains/dashboard/index.ts'
import { departmentsContracts } from './domains/departments/index.ts'
import { dictsContracts } from './domains/dicts/index.ts'
import { exportsContracts } from './domains/exports/index.ts'
import { importsContracts } from './domains/imports/index.ts'
import { noticesContracts } from './domains/notices/index.ts'
import { notificationsContracts } from './domains/notifications/index.ts'
import { opsContracts } from './domains/ops/index.ts'
import { paramsContracts } from './domains/params/index.ts'
import { resourcesContracts } from './domains/resources/index.ts'
import { rolesContracts } from './domains/roles/index.ts'
import { sessionsContracts } from './domains/sessions/index.ts'
import { usersContracts } from './domains/users/index.ts'

/**
 * 管理端契约聚合：从各业务域的 `admin` 子契约按路由 key 组装。
 * 新增业务域时直接放在 `domains/<domain>/`，再在此处挂一个 key。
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
