import { auditLogs, loginLogs } from '@verluma/db/schema'

export const auditLogScopeColumns = {
  departmentIdCol: auditLogs.departmentId,
  ownerIdCol: auditLogs.actorId,
} as const

export const loginLogScopeColumns = {
  departmentIdCol: loginLogs.departmentId,
  ownerIdCol: loginLogs.userId,
} as const
