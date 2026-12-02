import { adminAuditLogsContract } from './admin.ts'

// audit-logs 域的三端契约（按端取用；未实现的端不会出现在此对象中）
export const auditLogsContracts = {
  admin: adminAuditLogsContract,
}
