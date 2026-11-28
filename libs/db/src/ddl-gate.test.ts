import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { checkMigrationsDir, inspectMigrationSql, listSqlFiles, runSquawkGate } from './ddl-gate.ts'
import { readMigrationDirectives } from './migrate.ts'

const tempDir = await mkdtemp(join(tmpdir(), 'verluma-ddl-gate-'))

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

async function writeTempSql(name: string, sql: string): Promise<string> {
  const filePath = join(tempDir, name)
  await writeFile(filePath, sql, 'utf8')
  return filePath
}

describe('迁移 SQL 静态 DDL 门禁（项目特有规则）', () => {
  it('真实仓库初始迁移同时通过项目门禁与 Squawk 原生规则', async () => {
    const migrationsDir = resolve(dirname(import.meta.filename), '..', 'migrations')
    await expect(checkMigrationsDir(migrationsDir)).resolves.toEqual([])
    await expect(runSquawkGate(await listSqlFiles(migrationsDir))).resolves.toBe(true)
  })

  it('Squawk 2.74 未覆盖普通 TRUNCATE，由项目门禁最小化保留拦截', () => {
    const sql = `
      TRUNCATE TABLE "audit_logs";
      TRUNCATE TABLE "login_logs" CASCADE;
    `
    expect(inspectMigrationSql('0001_truncate.sql', sql).map((v) => v.rule)).toEqual([
      'TRUNCATE',
      'TRUNCATE',
    ])
  })

  it('天然免疫注释与 dollar-quoted 字面量中的 TRUNCATE 关键词', () => {
    const sql = `
      CREATE FUNCTION "wipe_placeholder"() RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        -- 伪代码：TRUNCATE TABLE "audit_logs";
        EXECUTE 'TRUNCATE TABLE "login_logs"';
      END;
      $$;
      SELECT 'TRUNCATE TABLE "fake";';
    `
    expect(inspectMigrationSql('0002_dollar_quoted.sql', sql)).toEqual([])
  })

  it('CONCURRENTLY 索引操作强制要求声明 -- migrate:no-transaction', () => {
    const missingDirective = `
      CREATE INDEX CONCURRENTLY "params_name_idx" ON "params" ("name");
      DROP INDEX CONCURRENTLY "params_old_idx";
    `
    expect(
      inspectMigrationSql('0003_missing_no_tx.sql', missingDirective).map((v) => v.rule),
    ).toEqual(['CONCURRENT_INDEX_NEEDS_NO_TRANSACTION', 'CONCURRENT_INDEX_NEEDS_NO_TRANSACTION'])

    const withDirective = `
      -- migrate:no-transaction
      -- migrate:statement-timeout=0
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "params_name_idx" ON "params" ("name");
      DROP INDEX CONCURRENTLY IF EXISTS "params_old_idx";
    `
    expect(inspectMigrationSql('0004_valid_concurrent.sql', withDirective)).toEqual([])
  })

  it('正文、字面量和块注释中的伪指令不能关闭事务或语句超时', () => {
    const sql = [
      '/* 注释 /* 嵌套 */ -- migrate:no-transaction */',
      '-- 说明 -- migrate:statement-timeout=0',
      "SELECT '-- migrate:no-transaction', $$-- migrate:statement-timeout=0$$;",
      '-- migrate:no-transaction',
      '-- migrate:statement-timeout=0',
      'CREATE INDEX CONCURRENTLY idx ON items (id);',
    ].join('\r\n')
    expect(readMigrationDirectives(sql)).toEqual({
      noTransaction: false,
      disableStatementTimeout: false,
    })
    expect(inspectMigrationSql('late.sql', sql).map((v) => v.rule)).toEqual([
      'CONCURRENT_INDEX_NEEDS_NO_TRANSACTION',
    ])
    expect(
      readMigrationDirectives(
        '/* 说明 */\n-- migrate:no-transaction\n-- migrate:statement-timeout=0\n' + sql,
      ),
    ).toEqual({ noTransaction: true, disableStatementTimeout: true })
  })

  it('破坏性 DROP/ALTER 与索引规则全部交由 Squawk 原生规则，项目门禁不重复判定', () => {
    const sql = `
      DROP TABLE "legacy_logs";
      ALTER TABLE "params" DROP COLUMN "old_col";
      ALTER TABLE "params" ALTER COLUMN "value" TYPE integer;
      CREATE INDEX "params_name_idx" ON "params" ("name");
      DROP INDEX "params_old_idx";
    `
    expect(inspectMigrationSql('0005_native_rules.sql', sql)).toEqual([])
  })
})

describe('迁移 SQL 静态 DDL 门禁（真实调用 squawk-cli@2.74.0）', () => {
  it('拦截 DROP TABLE / DROP COLUMN / ALTER COLUMN TYPE / 对已有表非并发建索引', async () => {
    const dropTable = await writeTempSql('drop_table.sql', 'DROP TABLE IF EXISTS "legacy_logs";')
    await expect(runSquawkGate([dropTable])).resolves.toBe(false)

    const dropColumn = await writeTempSql(
      'drop_column.sql',
      'ALTER TABLE "params" DROP COLUMN IF EXISTS "old_col";',
    )
    await expect(runSquawkGate([dropColumn])).resolves.toBe(false)

    const alterType = await writeTempSql(
      'alter_type.sql',
      'ALTER TABLE "params" ALTER COLUMN "value" TYPE uuid;',
    )
    await expect(runSquawkGate([alterType])).resolves.toBe(false)

    const nonConcurrentIndex = await writeTempSql(
      'non_concurrent_index.sql',
      'CREATE INDEX IF NOT EXISTS "params_name_idx" ON "params" ("name");',
    )
    await expect(runSquawkGate([nonConcurrentIndex])).resolves.toBe(false)
  })

  it('官方 -- squawk-ignore <rule> 行内豁免可放行对应原生规则', async () => {
    const ignored = await writeTempSql(
      'ignored.sql',
      `
      -- squawk-ignore ban-drop-table
      DROP TABLE IF EXISTS "legacy_logs";
      -- squawk-ignore ban-drop-column
      ALTER TABLE "params" DROP COLUMN IF EXISTS "old_col";
      -- squawk-ignore changing-column-type
      ALTER TABLE "params" ALTER COLUMN "value" TYPE uuid;
      -- squawk-ignore require-concurrent-index-creation
      CREATE INDEX IF NOT EXISTS "params_name_idx" ON "params" ("name");
      `,
    )
    await expect(runSquawkGate([ignored])).resolves.toBe(true)
  })

  it('声明 -- migrate:no-transaction 的 CONCURRENTLY 文件按非事务模式放行', async () => {
    const concurrent = await writeTempSql(
      'concurrent.sql',
      `
      -- migrate:no-transaction
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "params_name_idx" ON "params" ("name");
      `,
    )
    await expect(runSquawkGate([concurrent])).resolves.toBe(true)
  })
})
