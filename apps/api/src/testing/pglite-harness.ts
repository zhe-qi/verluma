import { dirname, resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { Effect, Exit } from 'effect'

import { CurrentTx, DbService, type TransactionOptions } from '#infra/db.layer'
import { createPgliteMigrationClient, runMigrations } from '@verluma/db/migrate'

const REPO_ROOT = resolve(dirname(import.meta.filename), '..', '..', '..', '..')
const MIGRATIONS_DIR = resolve(REPO_ROOT, 'libs', 'db', 'migrations')

/** 非特权测试角色名称（NOSUPERUSER / NOBYPASSRLS，杜绝本地假绿） */
const TEST_APP_ROLE = 'app_user'

let templateSnapshotPromise: Promise<File | Blob> | undefined

/**
 * 进程级单例初始化 PGlite 模板快照：
 * 1. 执行真实 `libs/db/migrations` 迁移链；
 * 2. 创建非特权角色 `app_user` 并授予公有 schema 表的 DML 权限；
 * 3. 调用 `dumpDataDir('none')` 生成内存二进制快照供各用例毫秒级克隆恢复。
 */
function getPgliteTemplateSnapshot(): Promise<File | Blob> {
  if (!templateSnapshotPromise) {
    templateSnapshotPromise = (async () => {
      const pg = new PGlite()
      try {
        await runMigrations({
          migrationsDir: MIGRATIONS_DIR,
          client: createPgliteMigrationClient(pg),
          write: () => undefined,
        })

        await pg.exec(`
          CREATE ROLE "${TEST_APP_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN;
          GRANT USAGE ON SCHEMA public TO "${TEST_APP_ROLE}";
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${TEST_APP_ROLE}";
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${TEST_APP_ROLE}";
        `)

        return await pg.dumpDataDir('none')
      } finally {
        await pg.close()
      }
    })()
  }
  return templateSnapshotPromise
}

interface RollbackTxControl {
  /** 在外层测试事务回滚模式下，显式触发已排队的 `onAfterCommit` 副作用钩子 */
  readonly flushAfterCommit: Effect.Effect<void>
}

export interface PgliteTestHarness {
  readonly pg: PGlite
  readonly dbLayer: ReturnType<typeof DbService.layerPglite>
  /**
   * 模式 A（外层事务回滚 + `SET LOCAL ROLE app_user` + `flushAfterCommit()`）：
   * 显式绑定单连接，夹具与业务查询同连接可见，用例结束自动 `ROLLBACK`。
   */
  readonly runInRollbackTx: <A, E, R>(
    fn: (control: RollbackTxControl) => Effect.Effect<A, E, R>,
    options?: TransactionOptions,
  ) => Effect.Effect<A, E, R | DbService>
  /**
   * 模式 B（真提交 + `TRUNCATE ... CASCADE` 清理）：
   * 用于专门验证真实 `COMMIT` 后自动触发 `onAfterCommit` 及外部副作用。
   */
  readonly truncateAllTables: () => Promise<void>
  readonly close: () => Promise<void>
}

/**
 * 从模板快照克隆一个全新隔离的 PGlite 测试实例，默认运行在非特权角色 `app_user` 约束下。
 */
export async function createPgliteTestHarness(options?: {
  readonly defaultLocalRole?: string
}): Promise<PgliteTestHarness> {
  const snapshot = await getPgliteTemplateSnapshot()
  const pg = await PGlite.create({ loadDataDir: snapshot })
  const defaultLocalRole = options?.defaultLocalRole ?? TEST_APP_ROLE
  const dbLayer = DbService.layerPglite(pg, { defaultLocalRole })

  const runInRollbackTx = <A, E, R>(
    fn: (control: RollbackTxControl) => Effect.Effect<A, E, R>,
    txOptions?: TransactionOptions,
  ): Effect.Effect<A, E, R | DbService> =>
    Effect.gen(function* () {
      const db = yield* DbService
      // 保存用户程序的完整 Exit，强制事务回滚后再恢复成功、业务失败或中断。
      const result = yield* db
        .withTransaction(
          Effect.gen(function* () {
            const tx = yield* CurrentTx
            if (!tx) {
              return yield* Effect.die(new Error('测试事务未初始化'))
            }
            const flushAfterCommit = Effect.suspend(() =>
              Effect.forEach(tx.afterCommitHooks.splice(0), (hook) => Effect.ignore(hook), {
                discard: true,
              }),
            )
            const exit = yield* Effect.exit(fn({ flushAfterCommit }))
            return yield* Effect.fail({ _tag: 'TestRollback' as const, exit })
          }),
          txOptions,
        )
        .pipe(
          Effect.catchTag('TestRollback', (rollback) => Effect.succeed(rollback.exit)),
          Effect.orDie,
        )
      return Exit.isFailure(result) ? yield* Effect.failCause(result.cause) : result.value
    })

  const truncateAllTables = async () => {
    const result = await pg.query<{ tablename: string }>(`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename <> '__drizzle_migrations'
    `)
    if (result.rows.length === 0) {
      return
    }
    const tableList = result.rows.map((r) => `"public"."${r.tablename}"`).join(', ')
    await pg.exec(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`)
  }

  return {
    pg,
    dbLayer,
    runInRollbackTx,
    truncateAllTables,
    close: () => pg.close(),
  }
}
