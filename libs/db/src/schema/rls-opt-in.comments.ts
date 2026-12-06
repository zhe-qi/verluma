import { describeTable } from '@verluma/db-comments'

import { baseColumnComments, tenantColumnComments } from '../columns.ts'
import { rlsOptInRecords } from './rls-opt-in.ts'

export const rlsOptInComments = [
  describeTable(rlsOptInRecords, {
    table: '按需 Opt-in 多租户 PG RLS 回归验证表',
    columns: {
      id: baseColumnComments.id,
      tenantId: tenantColumnComments.tenantId,
      label: '测试记录标签',
      createdAt: baseColumnComments.createdAt,
    },
  }),
] as const
