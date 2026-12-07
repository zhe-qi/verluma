import { expect, it } from 'vitest'

import { DashboardOverviewInputSchema, DashboardOpsStatsOutputSchema } from '../domains.gen.ts'
import { dashboardOpsContract } from './dashboard-ops.absent.ts'
import { exportAuditEvents } from './export-audit.absent.ts'

it('卸载运维和导出后，不注册运维统计 RPC 或后台导出完成审计事件', () => {
  expect(dashboardOpsContract(DashboardOverviewInputSchema, DashboardOpsStatsOutputSchema)).toEqual(
    {},
  )
  expect(exportAuditEvents).toEqual([])
})
