import { expect, it } from 'vitest'

import { adminContract } from '@verluma/contract'

import { dashboardOpsRouter } from './dashboard-ops.absent.ts'
import { dashboardOpsRouter as activeRouter } from './dashboard-ops.gen.ts'

it('看板运维统计的处理器与契约同步装配', () => {
  expect(dashboardOpsRouter).toEqual({})
  expect(Object.hasOwn(activeRouter, 'opsStats')).toBe(
    Object.hasOwn(adminContract.dashboard, 'opsStats'),
  )
})
