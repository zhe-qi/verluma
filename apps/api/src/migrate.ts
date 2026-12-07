import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

import { Effect } from 'effect'

import { migratePostgres } from '@verluma/db/migrate'

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause))

const isDirectory = (candidate: string) =>
  Effect.tryPromise({
    try: () => stat(candidate, { throwIfNoEntry: false }),
    catch: toError,
  }).pipe(Effect.map((info) => info?.isDirectory() ?? false))

const resolveMigrationsDir = Effect.fn('resolveMigrationsDir')(function* () {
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
    if (yield* isDirectory(candidate)) {
      return candidate
    }
  }

  return yield* Effect.fail(new Error(`未找到数据库迁移目录，已尝试：\n${candidates.join('\n')}`))
})

const runProductionMigrateCliEffect = Effect.fn('runProductionMigrateCli')(function* () {
  const migrateUrl = process.env.DATABASE_MIGRATE_URL
  if (!migrateUrl) {
    return yield* Effect.fail(
      new Error(
        '缺少 DATABASE_MIGRATE_URL（严禁使用无 DDL 权限的应用运行账号 DATABASE_URL 执行迁移）',
      ),
    )
  }

  const migrationsDir = yield* resolveMigrationsDir()
  yield* Effect.tryPromise({
    try: () => migratePostgres(migrateUrl, migrationsDir),
    catch: toError,
  })
})

/**
 * 生产独立前置迁移入口（经 `tsdown` 打包为 `dist/migrate.js`，严禁由 `server.ts` 启动期自动执行）。
 */
export function runProductionMigrateCli(): Promise<void> {
  return Effect.runPromise(runProductionMigrateCliEffect())
}

const main = runProductionMigrateCliEffect().pipe(
  Effect.catch((error) =>
    Effect.sync(() => {
      process.stderr.write(`✗ 生产迁移执行失败：${error.message}\n`)
      process.exitCode = 1
    }),
  ),
  Effect.when(Effect.sync(() => import.meta.main)),
)

void Effect.runPromise(main)
