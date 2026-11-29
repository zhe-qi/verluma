import { isNull, sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { baseColumns, softDeleteColumns } from '../columns.ts'
import { users } from './auth.ts'
import {
  paramValueTypeEnum,
  recordStatusEnum,
  resourceUploadStatusEnum,
  resourceVisibilityEnum,
} from './enums.ts'
import { departments } from './org.ts'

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

/** 对象存储文件资源表（S3 上传与私有下载双预签名底座） */
export const resources = pgTable(
  'resources',
  {
    ...baseColumns,
    ...softDeleteColumns,
    objectKey: text('object_key').notNull(),
    originalName: text('original_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    visibility: resourceVisibilityEnum('visibility').notNull().default('private'),
    status: resourceUploadStatusEnum('status').notNull().default('pending'),
    checksumSha256: text('checksum_sha256'),
    etag: text('etag'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    departmentId: uuid('department_id').references(() => departments.id, {
      onDelete: 'set null',
    }),
  },
  (table) => [
    check('resources_size_bytes_non_negative', sql`${table.sizeBytes} >= 0`),
    uniqueIndex('resources_object_key_uq').on(table.objectKey),
    index('resources_owner_id_idx').on(table.ownerId),
    index('resources_department_id_idx').on(table.departmentId),
    index('resources_status_created_idx').on(table.status, table.createdAt),
  ],
)
