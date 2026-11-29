import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { and, eq, getTableColumns, getTableName, isTable } from 'drizzle-orm'
import { isPgEnum } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { describe, expect, it } from 'vitest'

import { runCommentsCommand } from '@verluma/db-comments'

import { dateToInstant, instantToDate } from './columns.ts'
import { commentDescriptors } from './comments.ts'
import { createPgliteMigrationClient, loadMigrationFiles, runMigrations } from './migrate.ts'
import * as schema from './schema/index.ts'
import { assertDemoSeedCliAllowed, seedDatabase, SEED_IDS } from './seed.ts'

describe('@verluma/db（PGlite 迁移、pgInstant、幂等种子与 Opt-in RLS 测试）', () => {
  const realMigrationsDir = resolve(dirname(import.meta.filename), '..', 'migrations')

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

  it('migrate.ts 幂等执行真实迁移、pgInstant 严禁返回 Date，且 seedDatabase 重复执行严格幂等', async () => {
    const pg = new PGlite()
    try {
      const client = createPgliteMigrationClient(pg)

      // 1. 首次迁移应执行全部文件，二次迁移严格跳过
      const firstRun = await runMigrations({
        migrationsDir: realMigrationsDir,
        client,
        write: () => undefined,
      })
      expect(firstRun.applied.length).toBeGreaterThanOrEqual(1)
      expect(firstRun.skipped).toEqual([])

      const secondRun = await runMigrations({
        migrationsDir: realMigrationsDir,
        client,
        write: () => undefined,
      })
      expect(secondRun.applied).toEqual([])
      expect(secondRun.skipped).toEqual(firstRun.applied)

      const db = drizzle({ client: pg })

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

      // 3b. display_username 回填后非空，data_scope 字典排序严格为 1~5（CUSTOM=4、SELF_ONLY=5）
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
      await runMigrations({
        migrationsDir: realMigrationsDir,
        client: createPgliteMigrationClient(pg),
        write: () => undefined,
      })
      const db = drizzle({ client: pg })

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

  it('迁移链落地导入导出、登录日志与通知公告索引，且种子幂等纠正 SELF_ONLY 排序', async () => {
    const pg = new PGlite()
    try {
      const tags = (await readdir(realMigrationsDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
      expect(tags.length).toBeGreaterThanOrEqual(1)

      const client = createPgliteMigrationClient(pg)
      const initRun = await runMigrations({
        migrationsDir: realMigrationsDir,
        client,
        write: () => undefined,
      })
      expect(initRun.applied).toEqual(tags)

      const newIndexes = await pg.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('import_jobs_error_resource_id_idx', 'login_logs_username_created_idx', 'login_logs_ip_address_created_idx', 'notices_status_pinned_published_idx', 'user_notifications_recipient_read_created_idx')`,
      )
      expect(newIndexes.rows.map((row) => row.indexname).toSorted()).toEqual([
        'import_jobs_error_resource_id_idx',
        'login_logs_ip_address_created_idx',
        'login_logs_username_created_idx',
        'notices_status_pinned_published_idx',
        'user_notifications_recipient_read_created_idx',
      ])

      // 种子幂等纠正：旧库 SELF_ONLY sortOrder=4 会与 CUSTOM 冲突，重跑种子后应回到 5
      const db = drizzle({ client: pg })
      await seedDatabase(db)
      await db
        .update(schema.dictItems)
        .set({ sortOrder: 4 })
        .where(
          and(
            eq(schema.dictItems.dictTypeId, SEED_IDS.dictDataScope),
            eq(schema.dictItems.value, 'SELF_ONLY'),
          ),
        )
      await seedDatabase(db)

      const dictItems = await db.select().from(schema.dictItems)
      const dataScopeSortOrders = dictItems
        .filter((item) => item.dictTypeId === SEED_IDS.dictDataScope)
        .map((item) => item.sortOrder)
        .toSorted((a, b) => a - b)
      expect(dataScopeSortOrders).toEqual([1, 2, 3, 4, 5])
    } finally {
      await pg.close()
    }
  })

  it('迁移子目录缺失 migration.sql 时报告文件路径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-incomplete-'))
    try {
      await mkdir(join(dir, '0001'))
      await expect(loadMigrationFiles(dir)).rejects.toMatchObject({
        code: 'ENOENT',
        path: join(dir, '0001', 'migration.sql'),
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('账本中间有缺口、已执行文件缺失或摘要漂移时不执行待迁移 SQL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-prefix-'))
    const pg = new PGlite()
    try {
      const options = {
        migrationsDir: dir,
        client: createPgliteMigrationClient(pg),
        write: () => undefined,
      }
      const last = join(dir, '003.sql')
      await writeFile(join(dir, '001.sql'), 'SELECT 1;')
      await writeFile(last, 'SELECT 3;')
      await runMigrations(options)
      const gap = join(dir, '002.sql')
      await writeFile(gap, 'CREATE TABLE unexpected (id integer);')
      await expect(runMigrations(options)).rejects.toThrow(/前缀/)
      await rm(gap)
      await rm(last)
      await expect(runMigrations(options)).rejects.toThrow(/前缀/)
      await writeFile(last, 'SELECT 33;')
      await writeFile(join(dir, '004.sql'), 'CREATE TABLE unexpected (id integer);')
      await expect(runMigrations(options)).rejects.toThrow(/003.*被篡改/)
      expect((await pg.query("SELECT to_regclass('unexpected') AS relation")).rows).toEqual([
        { relation: null },
      ])
    } finally {
      await pg.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('全局锁等待有界，非事务 SQL 成功或失败均恢复原会话超时', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-timeouts-'))
    const pg = new PGlite()
    try {
      const base = createPgliteMigrationClient(pg)
      const settings = async () =>
        (
          await pg.query(
            "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS stmt",
          )
        ).rows[0]
      const observed: unknown[] = []
      const options = {
        migrationsDir: dir,
        lockTimeout: '123ms',
        statementTimeout: '2s',
        write: () => undefined,
        client: {
          ...base,
          async query<T extends Record<string, unknown>>(
            text: string,
            params?: readonly unknown[],
          ) {
            if (text.includes('pg_advisory_lock(')) {
              observed.push(await settings())
            }
            return base.query<T>(text, params)
          },
        },
      }
      await pg.exec("SET lock_timeout = '7s'; SET statement_timeout = '9s'")
      await expect(runMigrations({ ...options, lockTimeout: '0ms' })).rejects.toThrow(/大于零/)
      expect(observed).toEqual([])
      const original = { lock: '7s', stmt: '9s' }
      expect(await settings()).toEqual(original)
      await writeFile(
        join(dir, '001.sql'),
        "-- migrate:no-transaction\nCREATE TABLE seen AS SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS stmt;",
      )
      await runMigrations(options)
      expect(observed).toEqual([{ lock: '123ms', stmt: '9s' }])
      expect((await pg.query('SELECT * FROM seen')).rows).toEqual([{ lock: '123ms', stmt: '2s' }])
      expect(await settings()).toEqual(original)
      await writeFile(
        join(dir, '002.sql'),
        "-- migrate:no-transaction\n-- migrate:statement-timeout=0\nINSERT INTO seen SELECT current_setting('lock_timeout'), current_setting('statement_timeout'); SELECT 1/0;",
      )
      await expect(runMigrations(options)).rejects.toThrow(/division by zero/)
      expect((await pg.query("SELECT * FROM seen WHERE stmt = '0'")).rows).toEqual([
        { lock: '123ms', stmt: '0' },
      ])
      expect(await settings()).toEqual(original)
    } finally {
      await pg.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrate.ts 支持 -- migrate:no-transaction + -- migrate:statement-timeout=0，并拦截历史迁移篡改', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'verluma-migrate-'))
    const pg = new PGlite()
    try {
      const client = createPgliteMigrationClient(pg)
      const file1 = join(tempDir, '0001_create.sql')
      const file2 = join(tempDir, '0002_no_tx_idx.sql')

      await writeFile(
        file1,
        'CREATE TABLE "sample_items" ("id" uuid PRIMARY KEY DEFAULT uuidv7(), "code" text NOT NULL);',
        'utf8',
      )
      await writeFile(
        file2,
        [
          '-- migrate:no-transaction',
          '-- migrate:statement-timeout=0',
          'CREATE INDEX "sample_items_code_idx" ON "sample_items" ("code");',
          'CREATE INDEX "sample_items_id_idx" ON "sample_items" ("id");',
        ].join('\n'),
        'utf8',
      )

      const res = await runMigrations({
        migrationsDir: tempDir,
        client,
        write: () => undefined,
      })
      expect(res.applied).toEqual(['0001_create', '0002_no_tx_idx'])

      // CRLF 与 LF 换行符应算出一致摘要，不误报历史迁移篡改
      await writeFile(
        file2,
        [
          '-- migrate:no-transaction',
          '-- migrate:statement-timeout=0',
          'CREATE INDEX "sample_items_code_idx" ON "sample_items" ("code");',
          'CREATE INDEX "sample_items_id_idx" ON "sample_items" ("id");',
        ].join('\r\n'),
        'utf8',
      )
      const crlfReRun = await runMigrations({
        migrationsDir: tempDir,
        client,
        write: () => undefined,
      })
      expect(crlfReRun.applied).toEqual([])
      expect(crlfReRun.skipped).toEqual(['0001_create', '0002_no_tx_idx'])

      // 清理阶段抛错不得掩盖主迁移异常
      const brokenFile = join(tempDir, '0003_fail.sql')
      await writeFile(brokenFile, 'SELECT 1;', 'utf8')
      const failingClient = {
        query: async <TRow extends Record<string, unknown>>(
          text: string,
          params?: readonly unknown[],
        ) => {
          if (text.includes('pg_advisory_unlock')) {
            throw new Error('清理阶段解锁失败')
          }
          return client.query<TRow>(text, params)
        },
        exec: async (sqlText: string) => {
          if (sqlText === 'SELECT 1') {
            throw new Error('主迁移执行失败')
          }
          if (sqlText === 'ROLLBACK') {
            throw new Error('回滚阶段连接已断开')
          }
          return client.exec(sqlText)
        },
      }
      await expect(
        runMigrations({
          migrationsDir: tempDir,
          client: failingClient,
          write: () => undefined,
        }),
      ).rejects.toThrow('主迁移执行失败')
      await rm(brokenFile)

      // 篡改已执行的 0001 文件应快速失败报错
      await writeFile(file1, '-- tampered\nSELECT 1;', 'utf8')
      await expect(
        runMigrations({
          migrationsDir: tempDir,
          client,
          write: () => undefined,
        }),
      ).rejects.toThrow(/被篡改/)
    } finally {
      await pg.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('Opt-in RLS 表在非特权角色 app_user 下严格 Fail-Closed 且按 app.tenant_id 隔离', async () => {
    const pg = new PGlite()
    try {
      await runMigrations({
        migrationsDir: realMigrationsDir,
        client: createPgliteMigrationClient(pg),
        write: () => undefined,
      })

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
      await runMigrations({
        migrationsDir: realMigrationsDir,
        client: createPgliteMigrationClient(pg),
        write: () => undefined,
      })
      const db = drizzle({ client: pg })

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
    expect(() => assertDemoSeedCliAllowed({}, ['--allow-production'])).not.toThrow()
    expect(() => assertDemoSeedCliAllowed({ ALLOW_DEMO_SEED: 'true' }, [])).not.toThrow()
  })
})
