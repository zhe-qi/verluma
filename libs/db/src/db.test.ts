import { scryptSync } from 'node:crypto'
import { dirname, resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { eq, getTableColumns, getTableName, isTable } from 'drizzle-orm'
import { getTableConfig, isPgEnum } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { describe, expect, it } from 'vitest'

import { runCommentsCommand } from '@verluma/db-comments'

import { dateToInstant, instantToDate } from './columns.ts'
import { commentDescriptors } from './comments.ts'
import * as schema from './schema/index.ts'
import { assertDemoSeedCliAllowed, seedDatabase, SEED_IDS } from './seed.ts'

/** 按 Better Auth scrypt 参数校验 `salt:derivedKey` 格式的密码哈希是否匹配明文 */
function verifyScryptPassword(password: string, storedHash: string): boolean {
  const [salt, derivedKey] = storedHash.split(':')
  if (salt === undefined || derivedKey === undefined) {
    return false
  }
  const candidate = scryptSync(password.normalize('NFKC'), salt, 64, {
    N: 16384,
    r: 16,
    p: 1,
    maxmem: 128 * 16384 * 16 * 2,
  })
  return candidate.toString('hex') === derivedKey
}

describe('@verluma/db（PGlite 迁移、pgInstant、幂等种子与 Opt-in RLS 测试）', () => {
  const realMigrationsDir = resolve(dirname(import.meta.filename), '..', 'migrations')

  it('pgInstant 读取 PostgreSQL 文本时保留微秒及历史时区偏移秒', () => {
    const column = schema.params.createdAt
    expect(column.mapFromDriverValue(' 1900-01-01 12:00:00.123456+00:09:21 ').toString()).toBe(
      '1900-01-01T11:50:39.123456Z',
    )
    expect(column.mapFromDriverValue('2026-11-25 06:30:00.123456+08').toString()).toBe(
      '2026-11-24T22:30:00.123456Z',
    )
  })

  it('全库每张表的物理列和所有枚举均登记到注释描述中', () => {
    const columnsByTable: Record<string, string[]> = {}
    const enumNames: string[] = []
    for (const value of Object.values(schema)) {
      if (isTable(value)) {
        columnsByTable[getTableName(value)] = Object.values(getTableColumns(value))
          .map((column) => column.name)
          .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      } else if (isPgEnum(value)) {
        enumNames.push(value.enumName)
      }
    }
    expect(Object.keys(columnsByTable).length).toBeGreaterThanOrEqual(23)
    expect(enumNames.length).toBeGreaterThanOrEqual(16)
    const describedColumns = Object.fromEntries(
      commentDescriptors
        .filter((descriptor) => descriptor.kind === 'table')
        .map((descriptor) => [descriptor.tableName, Object.keys(descriptor.columns).toSorted()]),
    )
    expect(describedColumns).toEqual(columnsByTable)
    expect(
      commentDescriptors
        .filter((d) => d.kind === 'enum')
        .map((d) => d.enumName)
        .toSorted(),
    ).toEqual(enumNames.toSorted())
  })

  it('用户名在 Schema 中必填，导入任务要求提供 ETag 或对象版本', async () => {
    expect(schema.users.username.notNull).toBe(true)
    const constraint = getTableConfig(schema.importJobs).checks.find(
      (check) => check.name === 'import_jobs_source_identity_required',
    )
    expect(constraint).toBeDefined()

    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })
      await migrate(db, { migrationsFolder: realMigrationsDir })
      await seedDatabase(db, { includeDemoData: true })
      const schemaColumns = await pg.query<{
        table_name: string
        column_name: string
        is_nullable: string
      }>(`
        SELECT table_name, column_name, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND ((table_name = 'user' AND column_name = 'username')
            OR (table_name = 'export_jobs' AND column_name = 'scope_enforced'))
      `)
      expect(schemaColumns.rows).toEqual([
        { table_name: 'user', column_name: 'username', is_nullable: 'NO' },
      ])
      const insertJob = (etag: string | null, versionId: string | null) =>
        pg.query(
          `INSERT INTO import_jobs
            (owner_id, job_type, original_filename, source_object_key, source_etag, source_version_id)
            VALUES ($1, 'users', 'test.csv', 'imports/test.csv', $2, $3)
            RETURNING id`,
          [SEED_IDS.userSuperAdmin, etag, versionId],
        )
      await expect(insertJob('etag', null)).resolves.toMatchObject({ affectedRows: 1 })
      await expect(insertJob(null, 'version')).resolves.toMatchObject({ affectedRows: 1 })
      await expect(insertJob(null, null)).rejects.toMatchObject({
        code: '23514',
        constraint: constraint!.name,
      })
      await expect(insertJob('', '')).rejects.toMatchObject({
        code: '23514',
        constraint: constraint!.name,
      })
    } finally {
      await pg.close()
    }
  }, 10_000)

  it('Drizzle 官方迁移幂等执行真实迁移、pgInstant 严禁返回 Date，且 seedDatabase 重复执行严格幂等', async () => {
    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })

      // 1. 首次迁移应执行全部文件，二次迁移严格幂等跳过
      await migrate(db, { migrationsFolder: realMigrationsDir })
      await migrate(db, { migrationsFolder: realMigrationsDir })

      const appliedRows = await pg.query<{ name: string }>(
        `SELECT "name" FROM "drizzle"."__drizzle_migrations" ORDER BY "id" ASC`,
      )
      expect(appliedRows.rows.length).toBeGreaterThanOrEqual(1)

      const aiSnapshotColumns = await pg.query<{
        column_name: string
        data_type: string
        is_nullable: string
        column_default: string | null
      }>(`
        SELECT column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ai_tool_executions'
          AND column_name IN ('scope_snapshot', 'snapshot_json', 'proposal_json')
        ORDER BY column_name
      `)
      expect(aiSnapshotColumns.rows).toEqual(
        ['proposal_json', 'scope_snapshot', 'snapshot_json'].map((column_name) => ({
          column_name,
          data_type: 'jsonb',
          is_nullable: 'YES',
          column_default: null,
        })),
      )

      // 2. 验证 pgInstant() 写入与读出严格返回 Temporal.Instant 且绝非 instanceof Date
      const expectedInstant = Temporal.Instant.from('2026-11-25T06:30:00.123Z')
      const [insertedParam] = await db
        .insert(schema.params)
        .values({
          key: 'test.instant_check',
          name: '时间戳类型校验参数',
          value: 'ok',
          valueType: 'string',
          createdAt: expectedInstant,
          updatedAt: expectedInstant,
        })
        .returning()

      expect(insertedParam).toBeDefined()
      expect(insertedParam?.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(insertedParam?.createdAt).toBeInstanceOf(Temporal.Instant)
      expect(insertedParam?.createdAt instanceof Date).toBe(false)
      expect(insertedParam?.createdAt.toString()).toBe('2026-11-25T06:30:00.123Z')

      const [verification] = await db
        .insert(schema.verifications)
        .values({
          identifier: 'test.date_check',
          value: 'ok',
          expiresAt: instantToDate(expectedInstant),
        })
        .returning()
      expect(verification?.createdAt).toBeInstanceOf(Date)
      expect(verification?.expiresAt).toBeInstanceOf(Date)
      expect(dateToInstant(verification!.expiresAt).equals(expectedInstant)).toBe(true)

      // 2b. 验证 resources.size_bytes bigint (>2GiB)、departments text_pattern_ops 索引与 FORCE RLS
      const bigSizeBytes = 3_500_000_000
      const [insertedRes] = await db
        .insert(schema.resources)
        .values({
          objectKey: 'uploads/2026/11/big-video.mp4',
          originalName: 'big-video.mp4',
          mimeType: 'video/mp4',
          sizeBytes: bigSizeBytes,
          visibility: 'private',
          status: 'uploaded',
        })
        .returning()
      expect(insertedRes?.sizeBytes).toBe(bigSizeBytes)

      const patternIdxCheck = await pg.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE tablename = 'departments' AND indexname = 'departments_ancestors_pattern_idx'`,
      )
      expect(patternIdxCheck.rows[0]?.indexdef).toContain('text_pattern_ops')

      const forceRlsCheck = await pg.query<{ relforcerowsecurity: boolean }>(
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'rls_opt_in_records'`,
      )
      expect(forceRlsCheck.rows[0]?.relforcerowsecurity).toBe(true)

      const [queriedParam] = await db
        .select()
        .from(schema.params)
        .where(eq(schema.params.key, 'test.instant_check'))
      expect(queriedParam?.createdAt).toBeInstanceOf(Temporal.Instant)
      expect(queriedParam?.createdAt instanceof Date).toBe(false)

      // 3. 验证中文演示种子重复执行严格幂等
      await seedDatabase(db)
      await seedDatabase(db)

      const depts = await db.select().from(schema.departments)
      const allRoles = await db.select().from(schema.roles)
      const allUsers = await db.select().from(schema.users)
      const allAccounts = await db.select().from(schema.accounts)
      const allDictTypes = await db.select().from(schema.dictTypes)
      const allDictItems = await db.select().from(schema.dictItems)

      expect(depts).toHaveLength(11)
      expect(allRoles).toHaveLength(3)
      expect(allUsers).toHaveLength(2)
      expect(allAccounts).toHaveLength(2)
      expect(
        allAccounts.every((acc) => acc.providerId === 'credential' && acc.password?.includes(':')),
      ).toBe(true)
      expect(allDictTypes).toHaveLength(2)
      expect(allDictItems).toHaveLength(7)

      // 3b. 种子账号的 display_username 非空，data_scope 字典排序严格为 1~5（CUSTOM=4、SELF_ONLY=5）
      expect(
        allUsers.every((user) => user.displayUsername !== null && user.displayUsername.length > 0),
      ).toBe(true)
      const dataScopeSortOrders = allDictItems
        .filter((item) => item.dictTypeId === SEED_IDS.dictDataScope)
        .map((item) => item.sortOrder)
        .toSorted((a, b) => a - b)
      expect(dataScopeSortOrders).toEqual([1, 2, 3, 4, 5])

      // 4. 验证全库 20 张表与 12 个枚举的简体中文 PG COMMENT ON 增量同步闭环幂等
      const applyComments = await runCommentsCommand({
        command: 'apply',
        descriptors: commentDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(applyComments.exitCode).toBe(0)
      expect(applyComments.changeCount).toBeGreaterThan(50)

      const checkComments = await runCommentsCommand({
        command: 'check',
        descriptors: commentDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(checkComments.exitCode).toBe(0)
      expect(checkComments.changeCount).toBe(0)
    } finally {
      await pg.close()
    }
  })

  it('updated_at 触发器兜底自动刷新，且 CHECK 约束拒绝越界数值', async () => {
    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })
      await migrate(db, { migrationsFolder: realMigrationsDir })

      const fixed = Temporal.Instant.from('2026-11-25T06:30:00.123Z')
      const [created] = await db
        .insert(schema.params)
        .values({
          key: 'test.updated_at_trigger',
          name: '触发器前',
          value: 'v1',
          createdAt: fixed,
          updatedAt: fixed,
        })
        .returning()

      // UPDATE 未显式改写 updated_at 时，应由触发器推进为当前时间
      await db
        .update(schema.params)
        .set({ name: '触发器后' })
        .where(eq(schema.params.id, created!.id))
      const [reloaded] = await db
        .select()
        .from(schema.params)
        .where(eq(schema.params.id, created!.id))
      expect(reloaded?.updatedAt.equals(fixed)).toBe(false)

      // CHECK 约束拒绝负的 size_bytes（原生 SQL 以校验具体约束名）
      await expect(
        pg.query(
          `INSERT INTO "resources" ("object_key", "original_name", "mime_type", "size_bytes") VALUES ('uploads/negative.bin', 'negative.bin', 'application/octet-stream', -1)`,
        ),
      ).rejects.toThrow(/resources_size_bytes_non_negative/)
    } finally {
      await pg.close()
    }
  })

  it('迁移链落地导入导出、登录日志与通知公告索引', async () => {
    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })
      await migrate(db, { migrationsFolder: realMigrationsDir })

      const newIndexes = await pg.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('import_jobs_error_resource_id_idx', 'login_logs_username_created_idx', 'login_logs_ip_address_created_idx', 'notices_status_pinned_published_idx', 'user_notifications_recipient_created_idx', 'user_notifications_recipient_unread_idx')`,
      )
      expect(newIndexes.rows.map((row) => row.indexname).toSorted()).toEqual([
        'import_jobs_error_resource_id_idx',
        'login_logs_ip_address_created_idx',
        'login_logs_username_created_idx',
        'notices_status_pinned_published_idx',
        'user_notifications_recipient_created_idx',
        'user_notifications_recipient_unread_idx',
      ])
    } finally {
      await pg.close()
    }
  })

  it('Schema 加固迁移落地 2FA 唯一性、passkey uint32 上界、DBSC 一致性与存储删除队列约束', async () => {
    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })
      await migrate(db, { migrationsFolder: realMigrationsDir })
      await seedDatabase(db)

      // 1. two_factor 单用户唯一：第二条记录必须被唯一索引拒绝
      const twoFactorIndex = await pg.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'two_factor_user_id_uq'`,
      )
      expect(twoFactorIndex.rows[0]?.indexdef).toContain('UNIQUE')
      await pg.query(
        `INSERT INTO "two_factor" ("secret", "backup_codes", "user_id") VALUES ('totp-secret-1', '[]', $1)`,
        [SEED_IDS.userSuperAdmin],
      )
      await expect(
        pg.query(
          `INSERT INTO "two_factor" ("secret", "backup_codes", "user_id") VALUES ('totp-secret-2', '[]', $1)`,
          [SEED_IDS.userSuperAdmin],
        ),
      ).rejects.toThrow(/two_factor_user_id_uq/)

      // 2. passkey.counter 升级为 bigint + uint32 上界：接受高半区值，拒绝越界与负数
      const [highCounterPasskey] = await db
        .insert(schema.passkeys)
        .values({
          publicKey: 'p256-public-key-high',
          userId: SEED_IDS.userSuperAdmin,
          credentialID: 'credential-high-counter',
          counter: 3_000_000_000,
          deviceType: 'singleDevice',
          backedUp: false,
        })
        .returning()
      expect(highCounterPasskey?.counter).toBe(3_000_000_000)
      await expect(
        pg.query(
          `INSERT INTO "passkey" ("public_key", "user_id", "credential_id", "counter", "device_type", "backed_up") VALUES ('pk-out-of-range', $1, 'credential-out-of-range', 4294967296, 'singleDevice', false)`,
          [SEED_IDS.userSuperAdmin],
        ),
      ).rejects.toThrow(/passkey_counter_non_negative/)
      await expect(
        pg.query(
          `INSERT INTO "passkey" ("public_key", "user_id", "credential_id", "counter", "device_type", "backed_up") VALUES ('pk-negative', $1, 'credential-negative', -1, 'singleDevice', false)`,
          [SEED_IDS.userSuperAdmin],
        ),
      ).rejects.toThrow(/passkey_counter_non_negative/)

      // 3. session_dbsc_binding_consistent：device_bound=true 时公钥与刷新槽位必须同时存在
      await expect(
        pg.query(
          `INSERT INTO "session" ("expires_at", "token", "user_id", "device_bound", "device_public_key") VALUES (now() + interval '1 day', 'dbsc-token-pk-only', $1, true, 'dbsc-public-key')`,
          [SEED_IDS.userSuperAdmin],
        ),
      ).rejects.toThrow(/session_dbsc_binding_consistent/)
      await expect(
        pg.query(
          `INSERT INTO "session" ("expires_at", "token", "user_id", "device_bound", "device_refresh_slot") VALUES (now() + interval '1 day', 'dbsc-token-slot-only', $1, true, 1)`,
          [SEED_IDS.userSuperAdmin],
        ),
      ).rejects.toThrow(/session_dbsc_binding_consistent/)
      // 两项齐备时允许写入，且 device_bound=false 不受约束限制
      await pg.query(
        `INSERT INTO "session" ("expires_at", "token", "user_id", "device_bound", "device_public_key", "device_refresh_slot") VALUES (now() + interval '1 day', 'dbsc-token-complete', $1, true, 'dbsc-public-key', 1)`,
        [SEED_IDS.userSuperAdmin],
      )
      await db.insert(schema.sessions).values({
        expiresAt: instantToDate(Temporal.Instant.from('2027-01-01T00:00:00Z')),
        token: 'dbsc-token-unbound',
        userId: SEED_IDS.userSuperAdmin,
      })

      // 4. storage_delete_queue：唯一对象键 + set_updated_at 触发器
      const fixed = Temporal.Instant.from('2026-11-25T06:30:00.123Z')
      const [queued] = await db
        .insert(schema.storageDeleteQueue)
        .values({
          objectKey: 'uploads/2026/11/orphan.bin',
          reason: 'resource_deleted',
          createdAt: fixed,
          updatedAt: fixed,
        })
        .returning()
      expect(queued?.attempts).toBe(0)
      await expect(
        pg.query(
          `INSERT INTO "storage_delete_queue" ("object_key", "reason", "attempts") VALUES ('uploads/2026/11/orphan.bin', 'duplicate', 0)`,
        ),
      ).rejects.toThrow(/storage_delete_queue_object_key_uq/)
      await db
        .update(schema.storageDeleteQueue)
        .set({ attempts: 1, lastError: 'S3 AccessDenied' })
        .where(eq(schema.storageDeleteQueue.id, queued!.id))
      const [requeued] = await db
        .select()
        .from(schema.storageDeleteQueue)
        .where(eq(schema.storageDeleteQueue.id, queued!.id))
      expect(requeued?.updatedAt.equals(fixed)).toBe(false)
      expect(requeued?.attempts).toBe(1)
    } finally {
      await pg.close()
    }
  })

  it('seedDatabase 支持拆分基础系统数据与演示账号，并可显式轮换超管密码', async () => {
    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })
      await migrate(db, { migrationsFolder: realMigrationsDir })

      // 1. includeDemoAccounts=false 且未提供密码：仅落地基础系统数据，零账号、零凭据
      await seedDatabase(db, { includeDemoAccounts: false })
      expect(await db.select().from(schema.departments)).toHaveLength(11)
      expect(await db.select().from(schema.roles)).toHaveLength(3)
      expect(await db.select().from(schema.dictTypes)).toHaveLength(2)
      expect(await db.select().from(schema.users)).toHaveLength(0)
      expect(await db.select().from(schema.accounts)).toHaveLength(0)
      expect(await db.select().from(schema.userRoles)).toHaveLength(0)

      // 1b. 默认审计保留期与 AI 会话保留期对齐 180 天
      const [retentionParam] = await db
        .select()
        .from(schema.params)
        .where(eq(schema.params.key, 'sys.audit_log_retention_days'))
      expect(retentionParam?.value).toBe('180')

      // 1c. 开启轮换却未提供密码：必须 fail-closed 拒绝
      await expect(
        seedDatabase(db, { includeDemoAccounts: false, rotateSuperAdminPassword: true }),
      ).rejects.toThrow(/superAdminPassword/)

      // 2. 显式提供密码：只创建超管账号与凭据，仍不创建 member
      await seedDatabase(db, {
        includeDemoAccounts: false,
        superAdminPassword: 'Initial!SuperAdmin-2026',
      })
      const usersAfterAdmin = await db.select().from(schema.users)
      expect(usersAfterAdmin.map((user) => user.username)).toEqual(['admin'])
      expect(usersAfterAdmin[0]?.mustChangePassword).toBe(false)
      const accountsAfterAdmin = await db.select().from(schema.accounts)
      expect(accountsAfterAdmin).toHaveLength(1)
      expect(accountsAfterAdmin[0]?.userId).toBe(SEED_IDS.userSuperAdmin)
      expect(accountsAfterAdmin[0]?.providerId).toBe('credential')
      const initialHash = accountsAfterAdmin[0]?.password
      expect(initialHash).toBeDefined()
      expect(verifyScryptPassword('Initial!SuperAdmin-2026', initialHash!)).toBe(true)

      // 3. 未开启轮换：重复执行不得覆写既有超管凭据
      await seedDatabase(db, {
        includeDemoAccounts: false,
        superAdminPassword: 'Ignored!SuperAdmin-2026',
      })
      const [unrotatedAccount] = await db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, SEED_IDS.userSuperAdmin))
      expect(unrotatedAccount?.password).toBe(initialHash)
      const [adminBeforeRotate] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, SEED_IDS.userSuperAdmin))
      expect(adminBeforeRotate?.mustChangePassword).toBe(false)

      // 4. rotateSuperAdminPassword=true：覆写哈希并强制下次登录改密
      await seedDatabase(db, {
        includeDemoAccounts: false,
        superAdminPassword: 'Rotated!SuperAdmin-2026',
        rotateSuperAdminPassword: true,
      })
      const [rotatedAccount] = await db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, SEED_IDS.userSuperAdmin))
      expect(rotatedAccount?.password).not.toBe(initialHash)
      expect(verifyScryptPassword('Rotated!SuperAdmin-2026', rotatedAccount!.password!)).toBe(true)
      expect(verifyScryptPassword('Initial!SuperAdmin-2026', rotatedAccount!.password!)).toBe(false)
      const [adminAfterRotate] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, SEED_IDS.userSuperAdmin))
      expect(adminAfterRotate?.mustChangePassword).toBe(true)

      // 轮换后仍不得顺手创建 member 演示账号
      const memberRows = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, SEED_IDS.userMember))
      expect(memberRows).toHaveLength(0)
      expect(await db.select().from(schema.accounts)).toHaveLength(1)

      // 5. 默认行为保持不变：includeDemoAccounts 默认 true 时仍创建 admin 与 member
      await seedDatabase(db)
      const members = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, SEED_IDS.userMember))
      expect(members).toHaveLength(1)
      expect(await db.select().from(schema.accounts)).toHaveLength(2)
    } finally {
      await pg.close()
    }
  })

  it('Opt-in RLS 表在非特权角色 app_user 下严格 Fail-Closed 且按 app.tenant_id 隔离', async () => {
    const pg = new PGlite()
    try {
      await migrate(drizzle({ client: pg }), { migrationsFolder: realMigrationsDir })

      const tenantA = '0195b4e2-0000-7000-8000-aaaaaaaaaaaa'
      const tenantB = '0195b4e2-0000-7000-8000-bbbbbbbbbbbb'

      await pg.exec(`
        CREATE ROLE app_user NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN;
        GRANT USAGE ON SCHEMA public TO app_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "rls_opt_in_records" TO app_user;
        INSERT INTO "rls_opt_in_records" ("tenant_id", "label") VALUES
          ('${tenantA}', '租户 A 数据'),
          ('${tenantB}', '租户 B 数据');
      `)

      // 未设置 app.tenant_id 时必须 Fail-Closed 返回 0 行
      await pg.exec('BEGIN')
      await pg.exec('SET LOCAL ROLE app_user')
      const withoutTenant = await pg.query<{ label: string }>(
        'SELECT "label" FROM "rls_opt_in_records"',
      )
      await pg.exec('COMMIT')
      expect(withoutTenant.rows).toHaveLength(0)

      // 设置租户 A 时仅可见租户 A 数据
      await pg.exec('BEGIN')
      await pg.exec('SET LOCAL ROLE app_user')
      await pg.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA])
      const onlyA = await pg.query<{ label: string }>('SELECT "label" FROM "rls_opt_in_records"')
      expect(onlyA.rows.map((r) => r.label)).toEqual(['租户 A 数据'])
      await expect(
        pg.query('INSERT INTO "rls_opt_in_records" ("tenant_id", "label") VALUES ($1, $2)', [
          tenantB,
          '跨租户写入',
        ]),
      ).rejects.toMatchObject({
        code: '42501',
        message: expect.stringContaining('row-level security'),
      })
      await pg.exec('ROLLBACK')

      // 设置租户 B 时仅可见租户 B 数据
      await pg.exec('BEGIN')
      await pg.exec('SET LOCAL ROLE app_user')
      await pg.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantB])
      const onlyB = await pg.query<{ label: string }>('SELECT "label" FROM "rls_opt_in_records"')
      await pg.exec('COMMIT')
      expect(onlyB.rows.map((r) => r.label)).toEqual(['租户 B 数据'])
    } finally {
      await pg.close()
    }
  })

  it('演示种子不预置可认证会话，且重复执行不覆写既有内置角色权限', async () => {
    const pg = new PGlite()
    try {
      const db = drizzle({ client: pg })
      await migrate(db, { migrationsFolder: realMigrationsDir })

      await seedDatabase(db, { includeDemoData: true })

      // 安全红线：session 表严禁写入演示可认证令牌（否则配合 bearer() 成为固定后门）
      const sessions = await db.select().from(schema.sessions)
      expect(sessions).toHaveLength(0)

      // 模拟管理员对内置 super_admin 权限做过定制，重跑种子后必须保留其现有值
      await db
        .update(schema.roles)
        .set({ permissions: ['dict:read'] })
        .where(eq(schema.roles.id, SEED_IDS.roleSuperAdmin))
      await seedDatabase(db, { includeDemoData: true })

      const [superAdminRole] = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.id, SEED_IDS.roleSuperAdmin))
      expect(superAdminRole?.permissions).toEqual(['dict:read'])
    } finally {
      await pg.close()
    }
  })

  it('assertDemoSeedCliAllowed 对 NODE_ENV 与显式放行标志严格 fail-closed', () => {
    // 未设置 NODE_ENV 与生产环境一律拒绝
    expect(() => assertDemoSeedCliAllowed({}, [])).toThrow(/NODE_ENV/)
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'production' }, [])).toThrow(/NODE_ENV/)
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'staging' }, [])).toThrow(/NODE_ENV/)

    // 仅开发/测试环境白名单直接放行
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'development' }, [])).not.toThrow()
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'test' }, [])).not.toThrow()

    // 显式放行标志与环境变量可覆盖默认拒绝
    expect(() => assertDemoSeedCliAllowed({}, ['--allow-demo-seed'])).not.toThrow()
    expect(() =>
      assertDemoSeedCliAllowed({ NODE_ENV: 'production' }, ['--allow-demo-seed']),
    ).not.toThrow()
    expect(() => assertDemoSeedCliAllowed({}, ['--allow-production'])).toThrow(/NODE_ENV/)
    expect(() => assertDemoSeedCliAllowed({ ALLOW_PRODUCTION_SEED: 'true' }, [])).toThrow(
      /NODE_ENV/,
    )
    expect(() => assertDemoSeedCliAllowed({ ALLOW_DEMO_SEED: 'true' }, [])).not.toThrow()
  })
})
