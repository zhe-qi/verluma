import { isNull } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { baseColumns, softDeleteColumns } from '../columns.ts'
import { recordStatusEnum } from './enums.ts'

/** 字典类型表 */
export const dictTypes = pgTable(
  'dict_types',
  {
    ...baseColumns,
    ...softDeleteColumns,
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    isPublic: boolean('is_public').notNull().default(false),
    status: recordStatusEnum('status').notNull().default('active'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [
    uniqueIndex('dict_types_code_active_uq').on(table.code).where(isNull(table.deletedAt)),
    index('dict_types_status_sort_idx').on(table.status, table.sortOrder),
  ],
)

/** 字典项明细表 */
export const dictItems = pgTable(
  'dict_items',
  {
    ...baseColumns,
    ...softDeleteColumns,
    dictTypeId: uuid('dict_type_id')
      .notNull()
      .references(() => dictTypes.id, { onDelete: 'cascade' }),
    value: text('value').notNull(),
    label: text('label').notNull(),
    description: text('description'),
    status: recordStatusEnum('status').notNull().default('active'),
    sortOrder: integer('sort_order').notNull().default(0),
    isDefault: boolean('is_default').notNull().default(false),
    extra: jsonb('extra').$type<Record<string, unknown> | null>(),
  },
  (table) => [
    uniqueIndex('dict_items_type_value_active_uq')
      .on(table.dictTypeId, table.value)
      .where(isNull(table.deletedAt)),
    index('dict_items_type_sort_idx').on(table.dictTypeId, table.sortOrder),
  ],
)
