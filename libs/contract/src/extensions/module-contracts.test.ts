import { expect, it } from 'vitest'

import { exportAuditEvents } from './export-audit.absent.ts'

it('卸载导出后，不注册后台导出完成审计事件', () => {
  expect(exportAuditEvents).toEqual([])
})
