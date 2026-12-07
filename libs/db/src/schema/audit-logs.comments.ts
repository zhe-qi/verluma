import { AuditLogSchema, LoginLogSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { auditLogs, loginLogs } from './audit-logs.ts'

export const auditLogsComments = [
  describeTable(auditLogs, {
    table: '关键操作审计日志表（含变更前后快照）',
    columns: {
      ...extractSchemaComments(AuditLogSchema),
    },
  }),

  describeTable(loginLogs, {
    table: '登录安全日志表（登录、禁用、锁定与会话撤销事件）',
    columns: {
      ...extractSchemaComments(LoginLogSchema),
    },
  }),
] as const
