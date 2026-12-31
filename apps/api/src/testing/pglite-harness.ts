import { openAsBlob } from 'node:fs'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { Effect, Exit } from 'effect'

import { CurrentTx, DbService, type TransactionOptions } from '#infra/db.layer'

import { createPgliteTemplate, TEST_APP_ROLE } from './pglite-harness-template.ts'

let templateSnapshotPromise: Promise<Blob> | undefined

async function getPgliteTemplateSnapshot(): Promise<Blob> {
  // 仅接受 Vitest 主进程当次注入的文件，普通测试和独立脚本保留进程内模板。
  if (process.env['VITEST_WORKER_ID']) {
    const { inject } = await import('vitest')
    const path = inject('pgliteTrialSnapshot')
    if (path) {
      return openAsBlob(path)
    }
  }
  return createPgliteTemplate()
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
  /** 包裹导出快照等业务时，外层回滚事务也必须满足业务要求的隔离级别。 */
  readonly rollbackIsolationLevel?: TransactionOptions['isolationLevel']
  readonly defaultLocalRole?: string
}): Promise<PgliteTestHarness> {
  const snapshot = await (templateSnapshotPromise ??= getPgliteTemplateSnapshot())
  const pg = await PGlite.create({ extensions: { btree_gist, pg_trgm }, loadDataDir: snapshot })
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
              // 回滚夹具仍持有唯一连接，模拟提交时在事务所属 Fiber 上顺序执行原任务。
              Effect.forEach(tx.afterCommitHooks.splice(0).flat(), (hook) => Effect.ignore(hook), {
                concurrency: 1,
                discard: true,
              }),
            )
            const exit = yield* Effect.exit(fn({ flushAfterCommit }))
            return yield* Effect.fail({ _tag: 'TestRollback' as const, exit })
          }),
          { isolationLevel: options?.rollbackIsolationLevel, ...txOptions },
        )
        .pipe(
          Effect.catchTag('TestRollback', (rollback) => Effect.succeed(rollback.exit)),
          Effect.orDie,
        )
      return Exit.isFailure(result) ? yield* Effect.failCause(result.cause) : result.value
    })

  const truncateAllTables = async () => {
    const result = await pg.query<{ target: string }>(`
      SELECT format('%I.%I', schemaname, tablename) AS target
      FROM pg_tables
      WHERE schemaname = 'public'
    `)
    if (result.rows.length === 0) {
      return
    }
    const tableList = result.rows.map((row) => row.target).join(', ')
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
