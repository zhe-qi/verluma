import { expect, it } from 'vitest'

import { exportAuditEvents } from './export-audit.absent.ts'
import { externalAuditEvents } from './external-audit.absent.ts'
import { printingAuditEvents } from './printing-audit.absent.ts'

it('卸载外部助手后不注册外部交接审计', () => {
  expect(externalAuditEvents).toEqual([])
})

it('卸载导出后，不注册后台导出完成审计事件', () => {
  expect(exportAuditEvents).toEqual([])
})

it('卸载打印后不注册字典清单审计', () => {
  expect(printingAuditEvents).toEqual([])
})
