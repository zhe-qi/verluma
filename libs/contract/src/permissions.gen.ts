// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

/* oxlint-disable no-restricted-imports -- 生成器按已安装域静态聚合权限。 */

import { permissions as aiPermissions } from './domains/ai/permissions.ts'
import { permissions as approvalsPermissions } from './domains/approvals/permissions.ts'
import { permissions as auditLogsPermissions } from './domains/audit-logs/permissions.ts'
import { permissions as contextEnginePermissions } from './domains/context-engine/permissions.ts'
import { permissions as departmentsPermissions } from './domains/departments/permissions.ts'
import { permissions as dictsPermissions } from './domains/dicts/permissions.ts'
import { permissions as exportsPermissions } from './domains/exports/permissions.ts'
import { permissions as importsPermissions } from './domains/imports/permissions.ts'
import { permissions as noticesPermissions } from './domains/notices/permissions.ts'
import { permissions as opsPermissions } from './domains/ops/permissions.ts'
import { permissions as paramsPermissions } from './domains/params/permissions.ts'
import { permissions as resourcesPermissions } from './domains/resources/permissions.ts'
import { permissions as rolesPermissions } from './domains/roles/permissions.ts'
import { permissions as usersPermissions } from './domains/users/permissions.ts'

export const domainPermissions = {
  ...aiPermissions,
  ...approvalsPermissions,
  ...auditLogsPermissions,
  ...contextEnginePermissions,
  ...departmentsPermissions,
  ...dictsPermissions,
  ...exportsPermissions,
  ...importsPermissions,
  ...noticesPermissions,
  ...opsPermissions,
  ...paramsPermissions,
  ...resourcesPermissions,
  ...rolesPermissions,
  ...usersPermissions,
} as const
