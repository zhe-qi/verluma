import { scryptSync } from 'node:crypto'
import { globSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { eq, getTableColumns, getTableName, isTable } from 'drizzle-orm'
import { isPgEnum } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { describe, expect, it as baseTest } from 'vitest'

import { runCommentsCommand } from '@verluma/db-comments'

import { dateToInstant, instantToDate } from './columns.ts'
import { commentDescriptors } from './comments.ts'
import { assertMigrationHistory, readRequiredMigrations } from './migration-history.ts'
import * as schema from './schema/index.ts'
import { assertDemoSeedCliAllowed, seedDatabase, SEED_IDS } from './seed.ts'

const realMigrationsDir = resolve(import.meta.dirname, '..', 'migrations')

// 文件内只运行一次初始迁移。各用例从同一份空库快照独立恢复，写入、角色和事务互不影响。
const migratedTest = baseTest.extend('migrationSnapshot', { scope: 'file' }, async () => {
  const pg = new PGlite({ extensions: { btree_gist, pg_trgm } })
  try {
    await migrate(drizzle({ client: pg }), { migrationsFolder: realMigrationsDir })
    return await pg.dumpDataDir('none')
  } finally {
    await pg.close()
  }
})

const it = migratedTest.extend('pg', async ({ migrationSnapshot }, { onCleanup }) => {
  const pg = await PGlite.create({
    extensions: { btree_gist, pg_trgm },
    loadDataDir: migrationSnapshot,
  })
  onCleanup(() => pg.close())
  return pg
})

it('迁移快照恢复后可启用 UUID 范围排斥约束', async ({ pg }) => {
  await pg.exec(`
    CREATE EXTENSION IF NOT EXISTS btree_gist;
    CREATE TEMP TABLE adoption_probe (
      id uuid, period tstzrange,
      EXCLUDE USING gist (id WITH =, period WITH &&)
    );
    INSERT INTO adoption_probe VALUES (uuidv7(), tstzrange(now(), NULL));
  `)
  await expect(
    pg.exec('INSERT INTO adoption_probe SELECT * FROM adoption_probe'),
  ).rejects.toMatchObject({
    code: '23P01',
  })
})

const hasDepartments = Object.hasOwn(schema, 'departments')

async function checkDepartmentSeeds(pg: PGlite) {
  const result = await pg.query(
    hasDepartments
      ? 'SELECT count(*)::integer AS count FROM departments'
      : "SELECT to_regclass('public.departments') AS name",
  )
  expect(result.rows).toEqual(hasDepartments ? [{ count: 11 }] : [{ name: null }])
}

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
    // 核心与可选模块共用测试，私有枚举必须与对应业务表一起出现或移除。
    expect(Object.keys(columnsByTable).length).toBeGreaterThanOrEqual(22 + Number(hasDepartments))
    expect(enumNames).toContain('record_status')
    expect(enumNames.filter((name) => name.startsWith('ai_'))).toHaveLength(
      Object.hasOwn(schema, 'aiRuns') ? 6 : 0,
    )
    expect(enumNames.filter((name) => name.startsWith('export_'))).toHaveLength(
      Object.hasOwn(schema, 'exportJobs') ? 3 : 0,
    )
    expect(enumNames.includes('import_job_status')).toBe(Object.hasOwn(schema, 'importJobs'))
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

  describe('PGlite 真实迁移', () => {
    it('Drizzle 逐项应用当前工程的迁移，重跑时不重复登记', async ({ pg }) => {
      const applied = async () =>
        (
          await pg.query<{ id: number; name: string; hash: string }>(
            'SELECT id, name, hash FROM drizzle.__drizzle_migrations ORDER BY id',
          )
        ).rows
      const files = globSync('*/migration.sql', { cwd: realMigrationsDir }).map(dirname).sort()
      expect(files.length).toBeGreaterThan(0)
      const before = await applied()
      expect(before.map(({ name }) => name)).toEqual(files)
      const required = readRequiredMigrations(realMigrationsDir)
      assertMigrationHistory(required, before, 'ready')
      // 新旧版本共用数据库时，额外的迁移不应阻止旧实例重启。
      assertMigrationHistory(required, [...before, { name: 'later', hash: 'later' }], 'ready')
      await migrate(drizzle({ client: pg }), { migrationsFolder: realMigrationsDir })
      expect(await applied()).toEqual(before)
    })

    it('缺少本版迁移时只允许迁移器继续，已登记的同名文件变化则两端均拒绝', async ({ pg }) => {
      const required = readRequiredMigrations(realMigrationsDir)
      const { rows } = await pg.query<{ name: string; hash: string }>(
        'SELECT name, hash FROM drizzle.__drizzle_migrations ORDER BY id',
      )
      const pending = rows.slice(1)
      assertMigrationHistory(required, pending, 'before-migrate')
      expect(() => assertMigrationHistory(required, pending, 'ready')).toThrow(required[0]!.name)
      const changed = [{ name: required[0]!.name, hash: 'changed' }]
      for (const phase of ['before-migrate', 'ready'] as const) {
        expect(() => assertMigrationHistory(required, changed, phase)).toThrow('校验和不一致')
      }
      expect(() => assertMigrationHistory(required, [...rows, ...rows], 'ready')).toThrow(
        '名称重复',
      )
    })

    it('空库枚举、强制行级安全和更新时间触发器与安装模块一致', async ({ pg }) => {
      const enums = await pg.query<{ name: string }>(
        "SELECT typname AS name FROM pg_type WHERE typnamespace = 'public'::regnamespace AND typtype = 'e'",
      )
      expect(enums.rows.map(({ name }) => name).sort()).toEqual(
        commentDescriptors
          .filter((d) => d.kind === 'enum')
          .map((d) => d.enumName)
          .sort(),
      )
      const unguarded = await pg.query(`
        SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace
          AND relkind = 'r' AND (relname = 'rls_opt_in_records' OR starts_with(relname, 'enterprise_'))
          AND NOT (relrowsecurity AND relforcerowsecurity)
      `)
      expect(unguarded.rows).toEqual([])
      const exempt = Object.hasOwn(schema, 'aiRuns')
        ? ['ai_conversations', 'ai_tool_executions']
        : []
      const missing = await pg.query(
        `
        SELECT c.table_name FROM information_schema.columns c
        WHERE c.table_schema = 'public' AND c.column_name = 'updated_at'
          AND c.table_name <> ALL($1::text[])
          AND NOT EXISTS (
            SELECT 1 FROM pg_trigger t
            WHERE t.tgrelid = to_regclass(format('public.%I', c.table_name))
              AND t.tgname = c.table_name || '_set_updated_at' AND t.tgenabled = 'O'
          )
      `,
        [exempt],
      )
      expect(missing.rows).toEqual([])
    })

    it('实际建表与装配清单一致，用户名必填，AI 快照列可空且无默认值', async ({ pg }) => {
      const tables = await pg.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
      )
      expect(tables.rows.map(({ tablename }) => tablename).toSorted()).toEqual(
        commentDescriptors
          .filter((item) => item.kind === 'table')
          .map((item) => item.tableName)
          .toSorted(),
      )
      expect(schema.users.username.notNull).toBe(true)
      const username = await pg.query(`
        SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'user' AND column_name = 'username'
      `)
      expect(username.rows).toEqual([{ is_nullable: 'NO' }])

      // `ai_tool_executions` 是否应存在由装配后的 Schema 决定，不能用待验收的迁移结果判断。
      const expectedColumns = Object.hasOwn(schema, 'aiToolExecutions')
        ? ['proposal_json', 'scope_snapshot', 'snapshot_json']
        : []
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
        expectedColumns.map((column_name) => ({
          column_name,
          data_type: 'jsonb',
          is_nullable: 'YES',
          column_default: null,
        })),
      )
    })

    it('时间列按 Instant 和 Date 各自往返，资源大小支持超过 2 GiB', async ({ pg }) => {
      const db = drizzle({ client: pg })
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

      const [queriedParam] = await db
        .select()
        .from(schema.params)
        .where(eq(schema.params.key, 'test.instant_check'))
      expect(queriedParam?.createdAt).toBeInstanceOf(Temporal.Instant)
      expect(queriedParam?.createdAt instanceof Date).toBe(false)
    })

    it('重复写入种子不增加账号、角色或字典项，凭据与数据范围顺序正确', async ({ pg }) => {
      const db = drizzle({ client: pg })
      await seedDatabase(db)
      await seedDatabase(db)

      await checkDepartmentSeeds(pg)
      const allRoles = await db.select().from(schema.roles)
      const allUsers = await db.select().from(schema.users)
      const allAccounts = await db.select().from(schema.accounts)
      const allDictTypes = await db.select().from(schema.dictTypes)
      const allDictItems = await db.select().from(schema.dictItems)

      expect(allRoles).toHaveLength(3)
      expect(allUsers).toHaveLength(2)
      expect(allAccounts).toHaveLength(2)
      expect(
        allAccounts.every((acc) => acc.providerId === 'credential' && acc.password?.includes(':')),
      ).toBe(true)
      expect(allDictTypes).toHaveLength(2)
      expect(allDictItems).toHaveLength(7)

      expect(
        allUsers.every((user) => user.displayUsername !== null && user.displayUsername.length > 0),
      ).toBe(true)
      const dataScopeSortOrders = allDictItems
        .filter((item) => item.dictTypeId === SEED_IDS.dictDataScope)
        .map((item) => item.sortOrder)
        .toSorted((a, b) => a - b)
      expect(dataScopeSortOrders).toEqual([1, 2, 3, 4, 5])
    })

    it('空库迁移后表、列和枚举的中文注释已齐全', async ({ pg }) => {
      const checkComments = await runCommentsCommand({
        command: 'check',
        descriptors: commentDescriptors,
        executor: pg,
        write: () => undefined,
      })
      expect(checkComments.changeCount).toBe(0)
      expect(checkComments.exitCode).toBe(0)
    })

    it('updated_at 触发器兜底自动刷新，且 CHECK 约束拒绝越界数值', async ({ pg }) => {
      const db = drizzle({ client: pg })

      const config = await pg.query<{ proconfig: string[] | null }>(
        `SELECT proconfig FROM pg_proc WHERE oid = 'public.set_updated_at()'::regprocedure`,
      )
      expect(config.rows[0]?.proconfig).toContain('search_path=pg_catalog')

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

      const [explicit] = await db
        .update(schema.params)
        .set({ updatedAt: fixed })
        .where(eq(schema.params.id, created!.id))
        .returning({ updatedAt: schema.params.updatedAt })
      expect(explicit?.updatedAt.equals(fixed)).toBe(true)

      // CHECK 约束拒绝负的 size_bytes（原生 SQL 以校验具体约束名）
      await expect(
        pg.query(
          `INSERT INTO "resources" ("object_key", "original_name", "mime_type", "size_bytes") VALUES ('uploads/negative.bin', 'negative.bin', 'application/octet-stream', -1)`,
        ),
      ).rejects.toThrow(/resources_size_bytes_non_negative/)
    })

    it('迁移包含登录日志和消息索引，按装配保留部门路径索引', async ({ pg }) => {
      const patternIdxCheck = await pg.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE tablename = 'departments' AND indexname = 'departments_ancestors_pattern_idx'`,
      )
      const patternIndex = { indexdef: expect.stringContaining('text_pattern_ops') }
      expect(patternIdxCheck.rows).toEqual(hasDepartments ? [patternIndex] : [])

      const newIndexes = await pg.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('login_logs_username_created_idx', 'login_logs_ip_address_created_idx', 'notices_status_pinned_published_idx', 'user_notifications_recipient_created_idx', 'user_notifications_recipient_unread_idx')`,
      )
      expect(newIndexes.rows.map((row) => row.indexname).toSorted()).toEqual([
        'login_logs_ip_address_created_idx',
        'login_logs_username_created_idx',
        'notices_status_pinned_published_idx',
        'user_notifications_recipient_created_idx',
        'user_notifications_recipient_unread_idx',
      ])
    })

    it('手动授权不带期限，外部授权保留来源、任职和到期时间', async ({ pg }) => {
      await pg.exec(`
        INSERT INTO "user" (name, username) VALUES ('测试', 'test');
        INSERT INTO roles (name, code) VALUES ('测试', 'test');
        INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM "user" u, roles r;
        INSERT INTO user_roles (user_id, role_id, source, source_id, department_id, expires_at)
          SELECT u.id, r.id, 'dingtalk', 'rule', uuidv7(), now() - interval '1 day' FROM "user" u, roles r;
      `)
      await Promise.all(
        [
          "expires_at = now() WHERE source = 'manual'",
          "source_id = 'rule' WHERE source = 'manual'",
          "expires_at = NULL WHERE source = 'dingtalk'",
          "department_id = NULL WHERE source = 'dingtalk'",
          "source_id = 'manual' WHERE source = 'dingtalk'",
          "source = '' WHERE source = 'dingtalk'",
        ].map((patch) =>
          expect(pg.exec(`UPDATE user_roles SET ${patch}`)).rejects.toThrow(/user_roles_source_ck/),
        ),
      )
    })

    it('公告状态与发布时间、撤回时间一致，定向受众互斥', async ({ pg }) => {
      await pg.exec("INSERT INTO notices (title, content) VALUES ('标题', '正文')")
      await Promise.all(
        ["status = 'published'", 'published_at = now()', 'revoked_at = now()'].map((patch) =>
          expect(pg.exec(`UPDATE notices SET ${patch}`)).rejects.toThrow(/notices_lifecycle_ck/),
        ),
      )
      await Promise.all(
        [
          'target_role_ids = ARRAY[uuidv7()]',
          "target_scope = 'roles'",
          "target_scope = 'departments'",
          "target_scope = 'roles', target_role_ids = ARRAY[uuidv7()], target_department_ids = ARRAY[uuidv7()]",
        ].map((patch) =>
          expect(pg.exec(`UPDATE notices SET ${patch}`)).rejects.toThrow(/notices_targets_ck/),
        ),
      )
      await pg.exec(`
        UPDATE notices SET target_scope = 'departments', target_department_ids = ARRAY[uuidv7()];
        UPDATE notices SET status = 'published', published_at = now();
      `)
      await expect(pg.exec("UPDATE notices SET status = 'revoked'")).rejects.toThrow(
        /notices_lifecycle_ck/,
      )
      await pg.exec("UPDATE notices SET status = 'revoked', revoked_at = now()")
    })

    it('投递意图只接受对象输入和非负领取次数', async ({ pg }) => {
      await pg.exec(
        "INSERT INTO outbox_events (task_name, subject_id, input) VALUES ('test', uuidv7(), '{}')",
      )
      await expect(pg.exec('UPDATE outbox_events SET attempts = -1')).rejects.toThrow(
        /outbox_events_attempts_non_negative/,
      )
      await expect(pg.exec("UPDATE outbox_events SET input = '[]'")).rejects.toThrow(
        /outbox_events_input_object/,
      )
    })

    it('Schema 加固迁移落地 2FA 唯一性、passkey uint32 上界、DBSC 一致性与存储删除队列约束', async ({
      pg,
    }) => {
      const db = drizzle({ client: pg })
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

      // 3. 设备绑定状态始终与公钥一致，不能单独清空标志或写入公钥。
      for (const [bound, key] of [
        [true, null],
        [false, 'test-key'],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- 单连接顺序验证两种约束冲突
        await expect(
          pg.query(
            `INSERT INTO "session" ("user_id", "token", "expires_at", "device_bound", "public_key") VALUES ($1, 'invalid-binding', now(), $2, $3)`,
            [SEED_IDS.userSuperAdmin, bound, key],
          ),
        ).rejects.toThrow(/session_dbsc_binding_consistent/)
      }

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
    })

    it('seedDatabase 支持拆分基础系统数据与演示账号，并可显式轮换超管密码', async ({ pg }) => {
      const db = drizzle({ client: pg })

      // 1. includeDemoAccounts=false 且未提供密码：仅落地基础系统数据，零账号、零凭据
      await seedDatabase(db, { includeDemoAccounts: false })
      await checkDepartmentSeeds(pg)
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

      await expect(
        seedDatabase(db, { includeDemoAccounts: false, superAdminPassword: 'passwordpassword' }),
      ).rejects.toThrow(/superAdminPassword/)

      // 2. 显式提供密码：只创建超管账号与凭据，仍不创建 member
      await seedDatabase(db, {
        includeDemoAccounts: false,
        superAdminPassword: 'Initial!SuperAdmin-2026',
      })
      const usersAfterAdmin = await db.select().from(schema.users)
      expect(usersAfterAdmin.map((user) => user.username)).toEqual(['admin'])
      expect(usersAfterAdmin[0]?.mustChangePassword).toBe(true)
      await db
        .update(schema.users)
        .set({ mustChangePassword: false })
        .where(eq(schema.users.id, SEED_IDS.userSuperAdmin))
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
    })

    it('共享库检查识别旧版预置密码，跳过缺段或多段的凭据且不改写原值', async ({ pg }) => {
      const db = drizzle({ client: pg })
      await seedDatabase(db)
      const admin = eq(schema.accounts.userId, SEED_IDS.userSuperAdmin)
      const member = eq(schema.accounts.userId, SEED_IDS.userMember)
      const [account] = await db.select().from(schema.accounts).where(admin)
      const [salt, key] = account!.password!.split(':')
      await db.update(schema.accounts).set({ password: 'missing-key' }).where(member)
      await db
        .update(schema.accounts)
        .set({ password: `${salt}:${key!.toUpperCase()}` })
        .where(admin)
      await expect(seedDatabase(db, { includeDemoAccounts: false })).rejects.toThrow(/超管账号/)

      const malformed = `${account!.password}:extra`
      await db.update(schema.accounts).set({ password: malformed }).where(admin)
      await seedDatabase(db, { includeDemoAccounts: false })
      const [unchanged] = await db.select().from(schema.accounts).where(admin)
      expect(unchanged?.password).toBe(malformed)
    })

    it('显式轮换超管密码与会话撤销同事务，仅清理该账号的设备和两步验证记录', async ({ pg }) => {
      const db = drizzle({ client: pg })
      const userId = SEED_IDS.userSuperAdmin
      const expiresAt = instantToDate(Temporal.Instant.from('2099-01-01T00:00:00Z'))
      await seedDatabase(db)
      await db
        .update(schema.users)
        .set({ twoFactorEnabled: true })
        .where(eq(schema.users.id, userId))
      await db.insert(schema.twoFactors).values({ userId, secret: 'fixture', backupCodes: '[]' })
      await db.insert(schema.sessions).values([
        { userId, token: 'bound', deviceBound: true, publicKey: 'fixture', expiresAt },
        { userId, token: 'other', expiresAt },
        { userId: SEED_IDS.userMember, token: 'member', expiresAt },
      ])
      await db.insert(schema.verifications).values([
        { identifier: '2fa-login', value: userId, expiresAt },
        { identifier: '2fa-attempts-2fa-login', value: '1', expiresAt },
        { identifier: '2fa-otp-2fa-login', value: 'test', expiresAt },
        { identifier: 'trust-device-device', value: userId, expiresAt },
        { identifier: 'unrelated', value: userId, expiresAt },
        { identifier: '2fa-other', value: SEED_IDS.userMember, expiresAt },
      ])
      const owners = () => db.select({ userId: schema.sessions.userId }).from(schema.sessions)
      const [before] = await db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, userId))
      const rotate = {
        superAdminPassword: 'Rotated!SuperAdmin-2026',
        rotateSuperAdminPassword: true,
      }
      // 共享库仍有启用默认密码的 member，后续校验应使先前的显式轮换整体回滚。
      await expect(seedDatabase(db, { ...rotate, includeDemoAccounts: false })).rejects.toThrow(
        /member/,
      )
      const [rolledBack] = await db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, userId))
      expect(rolledBack?.password === before?.password).toBe(true)
      expect(await owners()).toHaveLength(3)
      expect(await db.select().from(schema.twoFactors)).toHaveLength(1)
      expect(await db.select().from(schema.verifications)).toHaveLength(6)

      await seedDatabase(db, rotate)
      expect(await owners()).toEqual([{ userId: SEED_IDS.userMember }])
      const [admin] = await db.select().from(schema.users).where(eq(schema.users.id, userId))
      expect(admin).toMatchObject({
        mustChangePassword: true,
        sessionEpoch: 1,
        twoFactorEnabled: false,
      })
      expect(await db.select().from(schema.twoFactors)).toHaveLength(0)
      expect(
        (
          await db
            .select({ identifier: schema.verifications.identifier })
            .from(schema.verifications)
        )
          .map((row) => row.identifier)
          .sort(),
      ).toEqual(['2fa-other', 'unrelated'])
    })

    it('Opt-in RLS 表在非特权角色 app_user 下严格 Fail-Closed 且按 app.tenant_id 隔离', async ({
      pg,
    }) => {
      const forceRlsCheck = await pg.query<{ relforcerowsecurity: boolean }>(
        `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'rls_opt_in_records'`,
      )
      expect(forceRlsCheck.rows[0]?.relforcerowsecurity).toBe(true)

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
    })

    it('在基础数据上补充演示数据不覆写既有内置角色权限', async ({ pg }) => {
      const db = drizzle({ client: pg })

      await seedDatabase(db, { includeDemoAccounts: false })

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
    })
  })

  it('assertDemoSeedCliAllowed 对 NODE_ENV 与显式放行标志严格 fail-closed', () => {
    // 未设置 NODE_ENV 与生产环境一律拒绝
    expect(() => assertDemoSeedCliAllowed({}, [])).toThrow(/NODE_ENV/)
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'production' }, [])).toThrow(/NODE_ENV/)
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'staging' }, [])).toThrow(/NODE_ENV/)

    // 仅开发/测试环境白名单直接放行
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'development' }, [])).not.toThrow()
    expect(() => assertDemoSeedCliAllowed({ NODE_ENV: 'test' }, [])).not.toThrow()

    // 仅当次命令可以显式放行
    expect(() => assertDemoSeedCliAllowed({}, ['--allow-demo-seed'])).not.toThrow()
    expect(() =>
      assertDemoSeedCliAllowed({ NODE_ENV: 'production' }, ['--allow-demo-seed']),
    ).not.toThrow()
    expect(() => assertDemoSeedCliAllowed({}, ['--allow-production'])).toThrow(/NODE_ENV/)
    expect(() => assertDemoSeedCliAllowed({ ALLOW_PRODUCTION_SEED: 'true' }, [])).toThrow(
      /NODE_ENV/,
    )
    expect(() =>
      assertDemoSeedCliAllowed({ NODE_ENV: 'production', ALLOW_DEMO_SEED: 'true' }, []),
    ).toThrow(/--allow-demo-seed/)
  })
})
