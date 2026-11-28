import { access } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { migratePostgres } from '@verluma/db/migrate'

async function resolveMigrationsDir(): Promise<string> {
  if (process.argv[2]) {
    return resolve(process.argv[2])
  }
  if (process.env.MIGRATIONS_DIR) {
    return resolve(process.env.MIGRATIONS_DIR)
  }

  const baseDir = dirname(import.meta.filename)
  const candidates = [
    resolve(baseDir, '..', 'migrations'),
    resolve(baseDir, '..', '..', '..', 'libs', 'db', 'migrations'),
    resolve(process.cwd(), 'libs', 'db', 'migrations'),
    resolve(process.cwd(), 'migrations'),
  ]

  for (const candidate of candidates) {
    try {
      // 逐项检查候选目录，优先命中容器内打包目录或工作区默认迁移目录
      // oxlint-disable-next-line no-await-in-loop
      await access(candidate)
      return candidate
    } catch {
      // 继续尝试下一个候选路径
    }
  }

  throw new Error(`未找到数据库迁移目录，已尝试：\n${candidates.join('\n')}`)
}

/**
 * 生产独立前置迁移入口（经 `tsdown` 打包为 `dist/migrate.js`，严禁由 `server.ts` 启动期自动执行）。
 */
export async function runProductionMigrateCli(): Promise<void> {
  const migrateUrl = process.env.DATABASE_MIGRATE_URL
  if (!migrateUrl) {
    throw new Error(
      '缺少 DATABASE_MIGRATE_URL（严禁使用无 DDL 权限的应用运行账号 DATABASE_URL 执行迁移）',
    )
  }

  const migrationsDir = await resolveMigrationsDir()
  await migratePostgres(migrateUrl, migrationsDir)
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  runProductionMigrateCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`✗ 生产迁移执行失败：${message}\n`)
    process.exitCode = 1
  })
}
