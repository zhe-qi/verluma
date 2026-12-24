import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  WorkbenchViewSchema,
  WorkbenchHistoryInputSchema,
  WorkbenchHistorySchema,
  WorkbenchPreviewInputSchema,
  SelectWorkbenchInputSchema,
  SaveWorkbenchInputSchema,
  WorkbenchReceiptSchema,
  DashboardAuditStatsOutputSchema,
  DashboardOverviewInputSchema,
  DashboardOverviewOutputSchema,
} from './schema.ts'

export const contract = {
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
  workbenchReceipt: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/workbench/receipt',
        summary: '按请求标识核对本人工作台保存回执',
        tags: ['工作台'],
      }),
    )
    .input(SaveWorkbenchInputSchema.pick({ requestId: true }))
    .output(WorkbenchReceiptSchema.nullable()),
  workbench: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/workbench',
        summary: '获取本人当前工作台',
        tags: ['工作台'],
      }),
    )
    .output(WorkbenchViewSchema),
  workbenchHistory: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/workbench/history',
        summary: '分页获取本人工作台版本摘要',
        tags: ['工作台'],
      }),
    )
    .input(WorkbenchHistoryInputSchema)
    .output(WorkbenchHistorySchema),
  workbenchPreview: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dashboard/workbench/preview',
        summary: '预览本人工作台版本或系统预设',
        tags: ['工作台'],
      }),
    )
    .input(WorkbenchPreviewInputSchema)
    .output(WorkbenchViewSchema),
  selectWorkbench: adminProcedure('self')
    .errors(pickOrpcErrors(['OPTIMISTIC_LOCK_CONFLICT', 'CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/dashboard/workbench/select',
        summary: '选用本人工作台版本或系统预设',
        tags: ['工作台'],
      }),
    )
    .input(SelectWorkbenchInputSchema)
    .output(WorkbenchViewSchema),
  saveWorkbench: adminProcedure('self')
    .errors(pickOrpcErrors(['OPTIMISTIC_LOCK_CONFLICT', 'CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/dashboard/workbench/save',
        summary: '保存本人工作台新版本',
        tags: ['工作台'],
      }),
    )
    .input(SaveWorkbenchInputSchema)
    .output(WorkbenchReceiptSchema),
}
