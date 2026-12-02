import { adminProcedure, contractRoute } from '#core/meta'

import {
  AuditLogIdInputSchema,
  AuditLogSchema,
  ListAuditLogsInputSchema,
  ListAuditLogsOutputSchema,
  ListLoginLogsInputSchema,
  ListLoginLogsOutputSchema,
} from './schema.ts'

export const adminAuditLogsContract = {
  list: adminProcedure('audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/audit-logs',
        summary: '分页查询管理操作审计日志列表（含链路 traceId 与数据权限过滤）',
        tags: ['安全治理'],
      }),
    )
    .input(ListAuditLogsInputSchema)
    .output(ListAuditLogsOutputSchema),

  getById: adminProcedure('audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/audit-logs/{id}',
        summary: '获取单条审计日志详情与变更前后值快照',
        tags: ['安全治理'],
      }),
    )
    .input(AuditLogIdInputSchema)
    .output(AuditLogSchema),

  listLoginLogs: adminProcedure('audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/audit-logs/login-logs',
        summary: '分页查询登录安全日志（登录成功/失败、账号禁用/锁定与会话撤销）',
        tags: ['安全治理'],
      }),
    )
    .input(ListLoginLogsInputSchema)
    .output(ListLoginLogsOutputSchema),
}
