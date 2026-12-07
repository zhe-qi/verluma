import type { z } from 'zod'

import { adminProcedure, contractRoute } from '#core/meta'

export function dashboardOpsContract<Input extends z.ZodType, Output extends z.ZodType>(
  input: Input,
  output: Output,
) {
  return {
    opsStats: adminProcedure('ops:read')
      .meta(
        contractRoute({
          method: 'GET',
          path: '/dashboard/ops-stats',
          summary: '获取全站异步任务健康度与平台治理指标',
          tags: ['概览看板'],
        }),
      )
      .input(input)
      .output(output),
  }
}
