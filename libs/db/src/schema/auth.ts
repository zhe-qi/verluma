import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  unique,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import {
  dateToInstant,
  pgDateTimestamp,
  pgDateTimestampNow,
  pgInstant,
  pgInstantNow,
  uuidV7PrimaryKey,
} from '../columns.ts'
import { recordStatusEnum } from './enums.ts'
import { roles } from './roles.ts'

/**
 * Better Auth 全局用户表（表名 `user` 对齐 Better Auth 默认约定，永不启用租户 RLS）。
 * 主键由 PostgreSQL 18 `DEFAULT uuidv7()` 生成（配合 `advanced.database.generateId: false`）。
 */
export const users = pgTable(
  'user',
  {
    id: uuidV7PrimaryKey(),
    name: text('name').notNull(),
    email: text('email'),
    emailVerified: boolean('email_verified').notNull().default(false),
    image: text('image'),
    username: text('username').notNull(),
    displayUsername: text('display_username'),
    status: recordStatusEnum('status').notNull().default('active'),
    enterpriseManaged: boolean('enterprise_managed').notNull().default(false),
    isSuperAdmin: boolean('is_super_admin').notNull().default(false),
    twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
    sessionEpoch: integer('session_epoch').notNull().default(0),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    deletedAt: pgDateTimestamp('deleted_at'),
    deletedBy: uuid('deleted_by'),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
  },
  (table) => [
    uniqueIndex('user_email_uq').on(table.email),
    uniqueIndex('user_username_uq').on(table.username),
    index('user_live_created_idx')
      .on(table.createdAt.desc().nullsFirst(), table.id)
      .where(sql`${table.deletedAt} IS NULL`),
    index('user_live_super_admin_idx')
      .on(table.id)
      .where(sql`${table.isSuperAdmin} AND ${table.deletedAt} IS NULL`),
    // migration:custom
    index('user_live_search_idx')
      .using(
        'gin',
        table.name.op('gin_trgm_ops'),
        table.username.op('gin_trgm_ops'),
        table.email.op('gin_trgm_ops'),
      )
      .where(sql`${table.deletedAt} IS NULL`),
    // endmigration
    index('user_status_idx').on(table.status),
  ],
)

/** 将认证适配器行转为业务层使用的时间类型。 */
export function toDomainUser(user: typeof users.$inferSelect) {
  return {
    ...user,
    createdAt: dateToInstant(user.createdAt),
    updatedAt: dateToInstant(user.updatedAt),
    deletedAt: user.deletedAt && dateToInstant(user.deletedAt),
  }
}

/** 认证与业务撤销共用一行。设备公钥和刷新序号仅供服务端使用。 */
export const sessions = pgTable(
  'session',
  {
    id: uuidV7PrimaryKey(),
    expiresAt: pgDateTimestamp('expires_at').notNull(),
    token: text('token').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceBound: boolean('device_bound').notNull().default(false),
    publicKey: text('public_key'),
    refreshSlot: bigint('refresh_slot', { mode: 'number' }).notNull().default(0),
    lastActiveAt: pgDateTimestamp('last_active_at'),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
  },
  (table) => [
    check(
      'session_dbsc_binding_consistent',
      sql`${table.deviceBound} = (${table.publicKey} IS NOT NULL)`,
    ),
    uniqueIndex('session_token_uq').on(table.token),
    index('session_user_expiry_idx').on(table.userId, table.expiresAt),
    index('session_expires_at_idx').on(table.expiresAt),
  ],
)

/** Better Auth 两步验证（TOTP）凭据表（永不启用租户 RLS） */
export const twoFactors = pgTable(
  'two_factor',
  {
    id: uuidV7PrimaryKey(),
    secret: text('secret').notNull(),
    backupCodes: text('backup_codes').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    verified: boolean('verified').notNull().default(true),
    failedVerificationCount: integer('failed_verification_count').notNull().default(0),
    lockedUntil: pgDateTimestamp('locked_until'),
  },
  (table) => [
    check('two_factor_failed_count_non_negative', sql`${table.failedVerificationCount} >= 0`),
    // 单用户仅允许保留一条有效 TOTP 凭据，防止并发启用 2FA 时落入重复记录
    uniqueIndex('two_factor_user_id_uq').on(table.userId),
  ],
)

/** Better Auth WebAuthn 公钥凭证，认证器私钥留在客户端。 */
export const passkeys = pgTable(
  'passkey',
  {
    id: uuidV7PrimaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialID: text('credential_id').notNull(),
    // WebAuthn signCount 为无符号 32 位整数（0..4294967295），使用 bigint 承接防止 int32 溢出
    counter: bigint('counter', { mode: 'number' }).notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull(),
    transports: text('transports'),
    createdAt: pgDateTimestampNow('created_at'),
    aaguid: text('aaguid'),
  },
  (table) => [
    check(
      'passkey_counter_non_negative',
      sql`${table.counter} >= 0 AND ${table.counter} <= 4294967295`,
    ),
    index('passkey_user_id_idx').on(table.userId),
    uniqueIndex('passkey_credential_id_uq').on(table.credentialID),
  ],
)

/** Better Auth 认证凭据与第三方 OAuth 绑定表（永不启用租户 RLS） */
export const accounts = pgTable(
  'account',
  {
    id: uuidV7PrimaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: pgDateTimestamp('access_token_expires_at'),
    refreshTokenExpiresAt: pgDateTimestamp('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
  },
  (table) => [
    index('account_user_id_idx').on(table.userId),
    uniqueIndex('account_provider_account_uq').on(table.providerId, table.accountId),
  ],
)

/** Better Auth 验证码与一次性令牌表（永不启用租户 RLS） */
export const verifications = pgTable(
  'verification',
  {
    id: uuidV7PrimaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: pgDateTimestamp('expires_at').notNull(),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
  },
  (table) => [
    index('verification_identifier_idx').on(table.identifier),
    index('verification_expires_at_idx').on(table.expiresAt),
  ],
)

/** 用户与角色多对多关联表（供 Cedar 按需切片求值读取） */
export const userRoles = pgTable(
  'user_roles',
  {
    id: uuidV7PrimaryKey(),
    // 部门是可裁剪模块。加载和写入时校验实际任职，裁剪后部门授权失效。
    departmentId: uuid('department_id'),
    expiresAt: pgInstant('expires_at'),
    source: text('source').notNull().default('manual'),
    sourceId: text('source_id').notNull().default('manual'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    createdAt: pgInstantNow('created_at'),
  },
  (table) => [
    check(
      'user_roles_source_ck',
      sql`(${table.source} = 'manual' and ${table.sourceId} = 'manual' and ${table.expiresAt} is null)
        or (${table.source} <> 'manual' and btrim(${table.source}) <> ''
          and btrim(${table.sourceId}) not in ('', 'manual')
          and ${table.departmentId} is not null and ${table.expiresAt} is not null)`,
    ),
    unique('user_roles_grant_uq')
      .on(table.userId, table.roleId, table.departmentId, table.source, table.sourceId)
      .nullsNotDistinct(),
    index('user_roles_department_idx')
      .on(table.departmentId)
      .where(sql`${table.departmentId} is not null`),
    index('user_roles_role_id_idx').on(table.roleId),
  ],
)
