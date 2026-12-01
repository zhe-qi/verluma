import { sql } from 'drizzle-orm'
import { customType, timestamp, uuid } from 'drizzle-orm/pg-core'

import { EntityCreatedAtSchema, EntityIdSchema, EntityUpdatedAtSchema } from '@verluma/contract'
import { extractSchemaComment } from '@verluma/db-comments'

function normalizePgTimestamptz(raw: string): string {
  // 兼容 PostgreSQL 文本输出格式（如 "2026-11-25 06:30:00.123456+00" 或 "+08"）
  let text = raw.trim().replace(' ', 'T')
  if (/[+-]\d{2}$/.test(text)) {
    text = `${text}:00`
  } else if (/[+-]\d{2}:\d{2}:\d{2}$/.test(text)) {
    text = text.slice(0, -3)
  }
  return text
}

/**
 * 统一封装 PostgreSQL `timestamptz` 列：
 * - 写入时序列化为标准 ISO UTC 字符串；
 * - 读取时无论底层驱动（`postgres-js` / `PGlite`）返回文本还是被 OID 1184 转成的 `Date`，
 *   一律收口返回原生 `Temporal.Instant`，彻底堵死裸 `Date` 漏网口。
 */
export const pgInstant = customType<{
  data: Temporal.Instant
  driverData: string | Date
}>({
  dataType() {
    // 与 PostgreSQL 内省返回的类型名一致，避免 push 把等价别名识别为类型变更。
    return 'timestamp with time zone'
  },
  toDriver(value: Temporal.Instant): string {
    return value.toString()
  },
  fromDriver(value: string | Date): Temporal.Instant {
    if (value instanceof Date) {
      return Temporal.Instant.fromEpochMilliseconds(value.getTime())
    }
    return Temporal.Instant.from(normalizePgTimestamptz(value))
  },
})

/** 默认值为 `now()` 的非空 `timestamptz` 列（返回 `Temporal.Instant`） */
export function pgInstantNow(name: string) {
  return pgInstant(name)
    .notNull()
    .default(sql`now()`)
}

/** Better Auth 在适配器边界以毫秒精度读写时间。 */
export function pgDateTimestamp(name: string) {
  return timestamp(name, { withTimezone: true, mode: 'date' })
}

export function pgDateTimestampNow(name: string) {
  return pgDateTimestamp(name)
    .notNull()
    .default(sql`now()`)
}

export function instantToDate(instant: Temporal.Instant): Date {
  // oxlint-disable-next-line verluma/no-bare-date -- Better Auth 需要原生 Date，此处仅转换已知毫秒值。
  return new Date(instant.epochMilliseconds)
}

export function dateToInstant(date: Date): Temporal.Instant {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime())
}

/** PG 18 原生时间有序主键 `uuid DEFAULT uuidv7()` */
export function uuidV7PrimaryKey(name = 'id') {
  return uuid(name)
    .primaryKey()
    .default(sql`uuidv7()`)
}

/** 业务表公共基础列（主键 + 审计时间戳 + 创建/更新人） */
export const baseColumns = {
  id: uuidV7PrimaryKey(),
  createdAt: pgInstantNow('created_at'),
  updatedAt: pgInstantNow('updated_at'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
}

/** 软删除表公共列（配合部分唯一索引 `WHERE deleted_at IS NULL` 使用） */
export const softDeleteColumns = {
  deletedAt: pgInstant('deleted_at'),
}

/** 公共基础列中文注释模板，主键与时间戳复用 `@verluma/contract` 公共字段描述 */
export const baseColumnComments = {
  id: extractSchemaComment(EntityIdSchema),
  createdAt: extractSchemaComment(EntityCreatedAtSchema),
  updatedAt: extractSchemaComment(EntityUpdatedAtSchema),
  createdBy: '创建人用户 ID',
  updatedBy: '最后更新人用户 ID',
} as const

/** 软删除列中文注释模板 */
export const softDeleteColumnComments = {
  deletedAt: '软删除时间（UTC，NULL 表示未删除）',
} as const
