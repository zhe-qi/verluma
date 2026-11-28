import { adminProcedure, contractRoute } from '#core/meta'

import {
  DashboardAuditStatsOutputSchema,
  DashboardOpsStatsOutputSchema,
  DashboardOverviewInputSchema,
  DashboardOverviewOutputSchema,
} from './schema.ts'

export const adminDashboardContract = {
  overview: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/overview',
        summary: '获取本人操作与登录统计及可见公告',
        tags: ['概览看板'],
      }),
    )
    .input(DashboardOverviewInputSchema)
    .output(DashboardOverviewOutputSchema),
  auditStats: adminProcedure('audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/audit-stats',
        summary: '获取数据范围内的会话、操作与登录统计',
        tags: ['概览看板'],
      }),
    )
    .input(DashboardOverviewInputSchema)
    .output(DashboardAuditStatsOutputSchema),
  opsStats: adminProcedure('ops:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/ops-stats',
        summary: '获取全站异步任务健康度与平台治理指标',
        tags: ['概览看板'],
      }),
    )
    .input(DashboardOverviewInputSchema)
    .output(DashboardOpsStatsOutputSchema),
}
