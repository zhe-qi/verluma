import { basename, dirname, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'

const ADVISORY_LOCK_KEY = 'verluma:migrations'

export interface MigratePostgresOptions {
  readonly lockTimeout?: string
  readonly statementTimeout?: string
}

/**
 * 使用 Drizzle 官方迁移器执行 PostgreSQL 迁移，并在单连接会话上附加：
 * 1. `pg_advisory_lock` 防多实例并发迁库冲突；
 * 2. `lock_timeout` 与 `statement_timeout` 护栏，防止长锁拖垮线上读写。
 */
export async function migratePostgres(
  migrateUrl: string,
  migrationsFolder: string,
  options: MigratePostgresOptions = {},
): Promise<void> {
  const lockTimeout = options.lockTimeout ?? '5s'
  const statementTimeout = options.statementTimeout ?? '30s'
  const sql = postgres(migrateUrl, { max: 1 })

  try {
    await sql`SELECT set_config('lock_timeout', ${lockTimeout}, false)`
    await sql`SELECT set_config('statement_timeout', ${statementTimeout}, false)`
    await sql`SELECT pg_advisory_lock(hashtext(${ADVISORY_LOCK_KEY}))`
    try {
      await migrate(drizzle({ client: sql }), { migrationsFolder })
    } finally {
      // oxlint-disable-next-line verluma/no-empty-catch -- 连接断开或主迁移失败时，不能让解锁异常覆盖原始错误。
      await sql`SELECT pg_advisory_unlock(hashtext(${ADVISORY_LOCK_KEY}))`.catch(() => undefined)
    }
  } finally {
    await sql.end()
  }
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
  process.stdout.write('✓ 数据库迁移完成。\n')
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
