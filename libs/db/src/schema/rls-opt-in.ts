import { sql } from 'drizzle-orm'
import { index, pgPolicy, pgTable, text, uuid } from 'drizzle-orm/pg-core'

import { pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'

/**
 * 按需 Opt-in 多租户 PG RLS 验证表。
 * 主干业务表默认采用单租户 + 部门数据权限；本表用于持续回归验证非特权账号下
 * `SET LOCAL app.tenant_id` 与 Fail-Closed RLS 策略（未设置租户变量时返回 0 行）。
 */
export const rlsOptInRecords = pgTable.withRLS(
  'rls_opt_in_records',
  {
    id: uuidV7PrimaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    label: text('label').notNull(),
    createdAt: pgInstantNow('created_at'),
  },
  (table) => [
    index('rls_opt_in_records_tenant_id_idx').on(table.tenantId),
    pgPolicy('rls_opt_in_tenant_isolation', {
      for: 'all',
      to: 'public',
      using: sql`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`,
      withCheck: sql`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`,
    }),
  ],
)
