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

import { baseColumns, pgInstantNow, softDeleteColumns, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'
import {
  paramValueTypeEnum,
  recordStatusEnum,
  resourcePurposeEnum,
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
    purpose: resourcePurposeEnum('purpose').notNull().default('general'),
    checksumSha256: text('checksum_sha256'),
    etag: text('etag'),
    versionId: text('version_id'),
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
    index('resources_purpose_created_idx').on(table.purpose, table.createdAt),
  ],
)

/** 对象存储待删除重试队列（持久化 S3 回收依据，避免删除失败或任务历史清理后遗留孤儿对象） */
export const storageDeleteQueue = pgTable(
  'storage_delete_queue',
  {
    id: uuidV7PrimaryKey(),
    objectKey: text('object_key').notNull(),
    reason: text('reason').notNull(),
    resourceId: uuid('resource_id'),
    attempts: integer('attempts').notNull().default(0),
    nextRetryAt: pgInstantNow('next_retry_at'),
    lastError: text('last_error'),
    createdAt: pgInstantNow('created_at'),
    updatedAt: pgInstantNow('updated_at'),
  },
  (table) => [
    check('storage_delete_queue_attempts_non_negative', sql`${table.attempts} >= 0`),
    uniqueIndex('storage_delete_queue_object_key_uq').on(table.objectKey),
    index('storage_delete_queue_next_retry_idx').on(table.nextRetryAt),
  ],
)
