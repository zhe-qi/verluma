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

import { baseColumns, pgInstantNow, softDeleteColumns } from '../columns.ts'
import { users } from './auth.ts'
import { recordStatusEnum } from './enums.ts'
import { roles } from './roles.ts'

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
  },
  (table) => [
    uniqueIndex('departments_code_active_uq').on(table.code).where(isNull(table.deletedAt)),
    index('departments_parent_id_idx').on(table.parentId),
    index('departments_list_order_idx')
      .on(table.ancestors, table.sortOrder, table.id)
      .where(isNull(table.deletedAt)),
    index('departments_ancestors_pattern_idx').on(table.ancestors.op('text_pattern_ops')),
    index('departments_status_sort_idx').on(table.status, table.sortOrder),
  ],
)

export const userDepartments = pgTable(
  'user_departments',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'restrict' }),
    isPrimary: boolean('is_primary').notNull().default(true),
  },
  (table) => [
    primaryKey({ name: 'user_departments_pk', columns: [table.userId, table.departmentId] }),
    uniqueIndex('user_departments_primary_uq')
      .on(table.userId)
      .where(sql`${table.isPrimary}`),
    index('user_departments_department_id_idx').on(table.departmentId),
  ],
)

export const departmentLeaders = pgTable(
  'department_leaders',
  {
    departmentId: uuid('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ name: 'department_leaders_pk', columns: [table.departmentId, table.userId] }),
    index('department_leaders_user_id_idx').on(table.userId),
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
