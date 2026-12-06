import { sql } from 'drizzle-orm'
import { customType, pgPolicy, timestamp, uuid } from 'drizzle-orm/pg-core'

import { EntityCreatedAtSchema, EntityIdSchema, EntityUpdatedAtSchema } from '@verluma/contract'
import { extractSchemaComment } from '@verluma/db-comments'

/**
 * 统一封装 PostgreSQL `timestamptz` 列：
 * - 写入时序列化为标准 ISO UTC 字符串；
 * - 读取文本时保留 PostgreSQL 的微秒精度，驱动返回 `Date` 时保留其毫秒精度。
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
      return value.toTemporalInstant()
    }
    return Temporal.Instant.from(value.trim())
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
  return date.toTemporalInstant()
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

/**
 * 多租户 PG RLS 事务级会话变量名（唯一真理源）：
 * 配合 `DbService.withTenant()` 参数化注入 `set_config('app.tenant_id', $1, true)` 与 `tenantRlsPolicy()` 使用。
 */
export const TENANT_SETTING_KEY = 'app.tenant_id' as const

/** 按需 Opt-in 多租户表公共列（所有租户隔离表统一使用 `tenant_id uuid NOT NULL`） */
export const tenantColumns = {
  tenantId: uuid('tenant_id').notNull(),
}

/**
 * 生成标准 Fail-Closed 租户 RLS 策略：
 * - 未在当前事务设置 `app.tenant_id`（或为空串）时 `NULLIF(..., '')::uuid` 返回 `NULL`，读返回 0 行、写被拒绝；
 * - 需配合 `pgTable.withRLS(...)`、非特权应用账号（`NOBYPASSRLS`）与 `DbService.withTenant()` 使用。
 */
export function tenantRlsPolicy(name: string) {
  // 使用标量子查询包裹 current_setting，引导 PostgreSQL 优化器提升为每语句求值一次的 InitPlan
  const predicate = sql`tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)`
  return pgPolicy(name, {
    for: 'all',
    to: 'public',
    using: predicate,
    withCheck: predicate,
  })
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

/** 多租户列中文注释模板 */
export const tenantColumnComments = {
  tenantId: '所属租户 ID（用于 PostgreSQL RLS 行级隔离）',
} as const
