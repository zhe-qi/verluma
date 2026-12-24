import process from 'node:process'

import { Effect } from 'effect'

import { migratePostgres } from '@verluma/db/migrate'

import { resolveMigrationsDir } from './migration-directory.ts'

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause))

const runProductionMigrateCliEffect = Effect.fn('runProductionMigrateCli')(function* () {
  const migrateUrl = process.env.DATABASE_MIGRATE_URL
  if (!migrateUrl) {
    return yield* Effect.fail(
      new Error(
        '缺少 DATABASE_MIGRATE_URL（严禁使用无 DDL 权限的应用运行账号 DATABASE_URL 执行迁移）',
      ),
    )
  }

  const migrationsDir = yield* resolveMigrationsDir(process.argv[2])
  yield* Effect.tryPromise({
    try: () =>
      migratePostgres(migrateUrl, migrationsDir, {
        production:
          (process.env.NODE_ENV ?? 'production') === 'production'
            ? { appRole: process.env.DATABASE_APP_ROLE }
            : undefined,
      }),
    catch: toError,
  })
})

/**
 * 生产独立前置迁移入口（经 `vp pack` 打包为 `dist/migrate.js`，严禁由 `server.ts` 启动期自动执行）。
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
