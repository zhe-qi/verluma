import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { rlsOptInRecords } from './rls-opt-in.ts'

export const rlsOptInComments = [
  describeTable(rlsOptInRecords, {
    table: '按需 Opt-in 多租户 PG RLS 回归验证表',
    columns: {
      id: baseColumnComments.id,
      tenantId: '演示租户 UUID（用于验证 app.tenant_id Fail-Closed 隔离）',
      label: '测试记录标签',
      createdAt: baseColumnComments.createdAt,
    },
  }),
] as const
