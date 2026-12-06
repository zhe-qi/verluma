import { isNull, sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

import { type Permission } from '@verluma/contract/permissions'

import { baseColumns, pgInstantNow, softDeleteColumns } from '../columns.ts'
import { dataScopeTypeEnum, recordStatusEnum } from './enums.ts'

/**
 * 部门树表（单租户默认 + 部门数据权限底座）。
 * `ancestors` 存储物化路径（如 `/rootId/parentId`），支持 `DEPT_AND_CHILDREN` 前缀索引高效查询。
 */
export const departments = pgTable(
  'departments',
  {
    ...baseColumns,
    ...softDeleteColumns,
    parentId: uuid('parent_id').references((): AnyPgColumn => departments.id, {
      onDelete: 'restrict',
    }),
    code: text('code').notNull(),
    name: text('name').notNull(),
    ancestors: text('ancestors').notNull().default('/'),
    sortOrder: integer('sort_order').notNull().default(0),
    status: recordStatusEnum('status').notNull().default('active'),
    leaderUserId: uuid('leader_user_id'),
  },
  (table) => [
    uniqueIndex('departments_code_active_uq').on(table.code).where(isNull(table.deletedAt)),
    index('departments_parent_id_idx').on(table.parentId),
    index('departments_leader_user_id_idx')
      .on(table.leaderUserId)
      .where(sql`${table.leaderUserId} IS NOT NULL`),
    index('departments_list_order_idx')
      .on(table.ancestors, table.sortOrder, table.id)
      .where(isNull(table.deletedAt)),
    index('departments_ancestors_pattern_idx').on(table.ancestors.op('text_pattern_ops')),
    index('departments_status_sort_idx').on(table.status, table.sortOrder),
  ],
)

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

/** 角色自定义数据范围（dataScope=CUSTOM）关联部门表 */
export const roleDepartments = pgTable(
  'role_departments',
  {
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'cascade' }),
    createdAt: pgInstantNow('created_at'),
  },
  (table) => [
    primaryKey({ name: 'role_departments_pk', columns: [table.roleId, table.departmentId] }),
    index('role_departments_department_id_idx').on(table.departmentId),
  ],
)
