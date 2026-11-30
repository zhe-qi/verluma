import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import type { PGlite } from '@electric-sql/pglite'
import { scanSync } from 'libpg-query'
import postgres from 'postgres'

import { splitSqlStatements } from './sql-parser.ts'

export interface MigrationClient {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly TRow[] }>
  exec(sqlText: string): Promise<void>
}

export interface MigrationFile {
  readonly tag: string
  readonly filePath: string
  readonly sql: string
  readonly hash: string
  readonly noTransaction: boolean
  readonly disableStatementTimeout: boolean
}

export interface RunMigrationsOptions {
  readonly migrationsDir: string
  readonly client: MigrationClient
  readonly lockTimeout?: string
  readonly statementTimeout?: string
  readonly write?: (line: string) => void
}

export interface RunMigrationsResult {
  readonly applied: readonly string[]
  readonly skipped: readonly string[]
}

const ADVISORY_LOCK_KEY = 'verluma:migrations'
/** 仅接受首条 SQL 之前独占一条行注释的迁移指令。 */
export function readMigrationDirectives(sql: string) {
  let noTransaction = false
  let disableStatementTimeout = false
  for (const token of scanSync(sql).tokens) {
    if (token.tokenName === 'C_COMMENT') {
      continue
    }
    if (token.tokenName !== 'SQL_COMMENT') {
      break
    }
    const line = token.text.trimEnd()
    noTransaction ||= /^--\s*migrate:no-transaction$/i.test(line)
    disableStatementTimeout ||= /^--\s*migrate:statement-timeout\s*=\s*0$/i.test(line)
  }
  return { noTransaction, disableStatementTimeout }
}

/** 将单个已保留（reserved）的 `postgres-js` 连接适配为 `MigrationClient` */
export function createPostgresMigrationClient(sql: postgres.ReservedSql): MigrationClient {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params: readonly unknown[] = [],
    ) {
      const rows = await sql.unsafe<TRow[]>(text, [...params] as postgres.ParameterOrJSON<never>[])
      return { rows }
    },
    async exec(sqlText: string) {
      await sql.unsafe(sqlText).simple()
    },
  }
}

/** 将 `PGlite` 实例适配为 `MigrationClient`（供本地迁移闭环测试使用） */
export function createPgliteMigrationClient(pg: PGlite): MigrationClient {
  return {
    query: (text, params = []) => pg.query(text, [...params]),
    exec: async (sqlText) => {
      await pg.exec(sqlText)
    },
  }
}

/** 统一 CRLF -> LF 后再算摘要，防止 Windows/Linux 换行差异误报历史迁移篡改 */
function sha256(content: string): string {
  return createHash('sha256').update(content.replaceAll('\r\n', '\n'), 'utf8').digest('hex')
}

/**
 * 发现并排序迁移文件，同时兼容 Drizzle 1.0 RC 目录布局（`<tag>/migration.sql`）与平铺 `*.sql`。
 */
export async function loadMigrationFiles(migrationsDir: string): Promise<readonly MigrationFile[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true })
  const discovered: Array<{ readonly tag: string; readonly filePath: string }> = []

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = join(migrationsDir, entry.name, 'migration.sql')
      discovered.push({ tag: entry.name, filePath: candidate })
    } else if (entry.isFile() && entry.name.endsWith('.sql')) {
      discovered.push({
        tag: entry.name.replace(/\.sql$/i, ''),
        filePath: join(migrationsDir, entry.name),
      })
    }
  }

  discovered.sort((a, b) => a.tag.localeCompare(b.tag))

  const result: MigrationFile[] = []
  for (const item of discovered) {
    // oxlint-disable-next-line no-await-in-loop
    const sqlContent = await readFile(item.filePath, 'utf8')
    if (result.at(-1)?.tag === item.tag) {
      throw new Error(`重复的本地迁移标签：${item.tag}`)
    }
    result.push({
      tag: item.tag,
      filePath: item.filePath,
      sql: sqlContent,
      hash: sha256(sqlContent),
      ...readMigrationDirectives(sqlContent),
    })
  }
  return result
}

interface AppliedMigrationRow extends Record<string, unknown> {
  tag: string
  hash: string
}

/** 保留执行阶段的原始错误，执行成功时仍须报告清理失败。 */
async function withCleanup<T>(run: () => Promise<T>, cleanup: () => Promise<unknown>): Promise<T> {
  let result: T
  try {
    result = await run()
  } catch (error) {
    // oxlint-disable-next-line verluma/no-empty-catch -- 调用方需要拿到导致此次迁移失败的原始错误。
    await cleanup().catch(() => undefined)
    throw error
  }
  await cleanup()
  return result
}

async function applySingleMigration(
  client: MigrationClient,
  migration: MigrationFile,
  lockTimeout: string,
  statementTimeout: string,
  write: (line: string) => void,
): Promise<void> {
  const statements = splitSqlStatements(migration.sql)

  async function executeAndRecord() {
    for (const stmt of statements) {
      // oxlint-disable-next-line no-await-in-loop
      await client.exec(stmt)
    }
    await client.query(`INSERT INTO "__drizzle_migrations" ("tag", "hash") VALUES ($1, $2)`, [
      migration.tag,
      migration.hash,
    ])
  }

  if (migration.noTransaction) {
    write(`▸ 执行非事务迁移：${migration.tag}`)
    const {
      rows: [previous],
    } = await client.query<{ statement_timeout: string }>('SHOW statement_timeout')
    await client.query("SELECT set_config('statement_timeout', $1, false)", [
      migration.disableStatementTimeout ? '0' : statementTimeout,
    ])
    await withCleanup(executeAndRecord, () =>
      client.query("SELECT set_config('statement_timeout', $1, false)", [
        previous!.statement_timeout,
      ]),
    )
    return
  }

  write(`▸ 执行事务迁移：${migration.tag}`)
  await client.exec('BEGIN')
  try {
    await client.query("SELECT set_config('lock_timeout', $1, true)", [lockTimeout])
    await client.query("SELECT set_config('statement_timeout', $1, true)", [statementTimeout])
    await executeAndRecord()
    await client.exec('COMMIT')
  } catch (error) {
    // oxlint-disable-next-line verluma/no-empty-catch -- 保留最先失败的迁移 SQL 错误，随后交给调用方报告。
    await client.exec('ROLLBACK').catch(() => undefined)
    throw error
  }
}

/**
 * 独立按文件迁移执行器（对应迁移护栏 #3）：
 * 1. 会话级 `pg_advisory_lock` 防多实例并发迁库冲突；
 * 2. `__drizzle_migrations` 记账并校验已执行迁移文件 SHA-256 防历史篡改；
 * 3. 默认每文件独立事务 + `set_config('lock_timeout', ..., true)` + `set_config('statement_timeout', ..., true)`；
 * 4. 标注 `-- migrate:no-transaction` 的并发索引单文件在事务外逐条执行，支持 `-- migrate:statement-timeout=0`。
 */
export async function runMigrations(options: RunMigrationsOptions): Promise<RunMigrationsResult> {
  const lockTimeout = options.lockTimeout ?? '5s'
  const statementTimeout = options.statementTimeout ?? '30s'
  const write =
    options.write ??
    ((line: string) => {
      process.stdout.write(`${line}\n`)
    })

  const { client } = options
  const migrations = await loadMigrationFiles(options.migrationsDir)

  async function applyPending() {
    await client.exec(`
      CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
        "id" serial PRIMARY KEY,
        "tag" text NOT NULL UNIQUE,
        "hash" text NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      );
    `)

    const appliedRows = await client.query<AppliedMigrationRow>(
      `SELECT "tag", "hash" FROM "__drizzle_migrations" ORDER BY "id" ASC`,
    )
    const skipped: string[] = []
    for (const [index, row] of appliedRows.rows.entries()) {
      const local = migrations[index]
      if (local?.tag !== row.tag) {
        throw new Error(
          `迁移账本不是本地清单的前缀：第 ${index + 1} 项已执行 "${row.tag}"，本地为 "${local?.tag ?? '清单结束'}"`,
        )
      }
      if (local.hash !== row.hash) {
        throw new Error(
          `已执行迁移 "${row.tag}" 的文件内容被篡改（数据库摘要 ${row.hash} != 当前文件摘要 ${local.hash}）`,
        )
      }
      skipped.push(row.tag)
    }

    const applied: string[] = []
    for (const migration of migrations.slice(skipped.length)) {
      // 迁移必须严格按版本顺序逐份串行执行
      // oxlint-disable-next-line no-await-in-loop
      await applySingleMigration(client, migration, lockTimeout, statementTimeout, write)
      applied.push(migration.tag)
    }

    write(`✓ 迁移完成：新增执行 ${applied.length} 份，跳过已执行 ${skipped.length} 份。`)
    return { applied, skipped }
  }

  // 会话级锁超时同时约束全局锁等待和事务外 DDL。
  const {
    rows: [previous],
  } = await client.query<{ lock_timeout: string }>('SHOW lock_timeout')
  const {
    rows: [configured],
  } = await client.query<{ timeout: string }>(
    "SELECT set_config('lock_timeout', $1, false) AS timeout",
    [lockTimeout],
  )
  return withCleanup(
    async () => {
      if (configured!.timeout === '0') {
        throw new Error('迁移锁超时必须大于零')
      }
      await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [ADVISORY_LOCK_KEY])
      return withCleanup(applyPending, () =>
        client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [ADVISORY_LOCK_KEY]),
      )
    },
    () => client.query("SELECT set_config('lock_timeout', $1, false)", [previous!.lock_timeout]),
  )
}

async function runFromCli(): Promise<void> {
  const migrateUrl = process.env.DATABASE_MIGRATE_URL
  if (!migrateUrl) {
    throw new Error(
      '缺少 DATABASE_MIGRATE_URL（严禁使用无 DDL 权限的应用运行账号 DATABASE_URL 执行迁移）',
    )
  }

  const defaultMigrationsDir = resolve(dirname(import.meta.filename), '..', 'migrations')
  const migrationsDir = resolve(process.argv[2] ?? defaultMigrationsDir)

  await migratePostgres(migrateUrl, migrationsDir)
}

/** 两个 CLI 共用独占连接，确保锁和迁移使用同一 PG 后端进程。 */
export async function migratePostgres(migrateUrl: string, migrationsDir: string): Promise<void> {
  const sql = postgres(migrateUrl, { max: 1 })
  await withCleanup(
    async () => {
      const reserved = await sql.reserve()
      try {
        await runMigrations({ migrationsDir, client: createPostgresMigrationClient(reserved) })
      } finally {
        reserved.release()
      }
    },
    () => sql.end(),
  )
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  basename(process.argv[1]) === 'migrate.ts' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  runFromCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`✗ 迁移执行失败：${message}\n`)
    process.exitCode = 1
  })
}
