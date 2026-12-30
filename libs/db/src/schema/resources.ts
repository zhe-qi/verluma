import { sql } from 'drizzle-orm'
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import type { ResourcePurpose } from '@verluma/contract/enums'

import { baseColumns, pgInstantNow, softDeleteColumns, uuidV7PrimaryKey } from '../columns.ts'
import { users } from './auth.ts'
import { resourceUploadStatusEnum, resourceVisibilityEnum } from './enums.ts'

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
    purpose: text('purpose').$type<ResourcePurpose>().notNull().default('general'),
    extra: jsonb('extra').$type<Record<string, unknown>>(),
    checksumSha256: text('checksum_sha256'),
    etag: text('etag'),
    versionId: text('version_id'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    departmentId: uuid('department_id'),
  },
  (table) => [
    check('resources_extra_object', sql`jsonb_typeof(${table.extra}) = 'object'`),
    check('resources_size_bytes_non_negative', sql`${table.sizeBytes} >= 0`),
    uniqueIndex('resources_object_key_uq').on(table.objectKey),
    index('resources_pending_reap_idx')
      .on(table.purpose, table.createdAt, table.id)
      .where(sql`${table.status}='pending' and ${table.deletedAt} is null`),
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

/** 首段写入前登记，进程退出后资源巡检仍能精确中止未完成的上传。 */
export const storageMultipartUploads = pgTable(
  'storage_multipart_uploads',
  {
    id: uuidV7PrimaryKey(),
    objectKey: text('object_key').notNull(),
    uploadId: text('upload_id').notNull(),
    nextRetryAt: pgInstantNow('next_retry_at'),
    createdAt: pgInstantNow('created_at'),
  },
  (table) => [
    uniqueIndex('storage_multipart_identity_uq').on(table.objectKey, table.uploadId),
    index('storage_multipart_due_idx').on(table.nextRetryAt),
  ],
)
