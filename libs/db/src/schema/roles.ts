import { isNull, sql } from 'drizzle-orm'
import { boolean, index, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core'

import type { RoleScopeOverride } from '@verluma/contract'
import { type Permission } from '@verluma/contract/permissions'

import { baseColumns, softDeleteColumns } from '../columns.ts'
import { dataScopeTypeEnum, recordStatusEnum } from './enums.ts'

/**
 * 角色表：定义 Cedar 动态 RBAC 权限点集合与默认行级数据范围（`dataScope`）。
 */
export const roles = pgTable(
  'roles',
  {
    ...baseColumns,
    ...softDeleteColumns,
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    dataScope: dataScopeTypeEnum('data_scope').notNull().default('SELF_ONLY'),
    scopeOverrides: jsonb('scope_overrides')
      .$type<RoleScopeOverride[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    permissions: text('permissions')
      .array()
      .$type<Permission>()
      .notNull()
      .default(sql`'{}'::text[]`),
    isSystem: boolean('is_system').notNull().default(false),
    status: recordStatusEnum('status').notNull().default('active'),
  },
  (table) => [
    uniqueIndex('roles_code_active_uq').on(table.code).where(isNull(table.deletedAt)),
    index('roles_status_idx').on(table.status),
  ],
)
