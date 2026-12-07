import { sql } from 'drizzle-orm'
import { boolean, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core'

import { baseColumns } from '../columns.ts'
import { paramValueTypeEnum } from './enums.ts'

/** 系统配置参数表 */
export const params = pgTable(
  'params',
  {
    ...baseColumns,
    key: text('key').notNull(),
    name: text('name').notNull(),
    value: text('value').notNull(),
    valueType: paramValueTypeEnum('value_type').notNull().default('string'),
    description: text('description'),
    isPublic: boolean('is_public').notNull().default(false),
    isReadonly: boolean('is_readonly').notNull().default(false),
  },
  (table) => [
    uniqueIndex('params_key_uq').on(table.key),
    index('params_public_idx').on(table.isPublic),
    index('params_public_key_idx')
      .on(table.key)
      .where(sql`${table.isPublic}`),
    index('params_created_at_id_idx').on(table.createdAt, table.id),
  ],
)
