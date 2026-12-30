import { assert, describe, it } from '@effect/vitest'
import { defineRelations, eq, sql } from 'drizzle-orm'
import { boolean, jsonb, pgTable, uuid } from 'drizzle-orm/pg-core'
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect'
import { SqlError, UniqueViolation } from 'effect/sql/SqlError'
import { Spy, TestClock } from 'effect/testing'
import { afterAll, beforeAll, vi } from 'vitest'

import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { assertTenantIsolation } from '#testing/tenant-isolation'
import { pgInstant, pgDateTimestamp, instantToDate, TENANT_SETTING_KEY } from '@verluma/db/columns'
import { dictItems, params, rlsOptInRecords } from '@verluma/db/schema'
import { createWideEventCollector, withWideEvent } from '@verluma/runtime'

import {
  AFTER_COMMIT_HOOK_TIMEOUT_MS,
  assertOutsideTransaction,
  CrossFiberTransactionDefect,
  DbService,
  mapPgError,
  mapPgUniqueViolation,
  pgUniqueConstraint,
} from './db.layer.ts'

describe('数据库启动时显式校验租户 RLS', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await harness.pg.exec('CREATE ROLE rls_bypass_test NOSUPERUSER BYPASSRLS')
  })

  afterAll(() => harness.close())

  const target = 'public.rls_opt_in_records'
  const startAs = (role: 'app_user' | 'rls_bypass_test', table: string) =>
    Effect.acquireUseRelease(
      Effect.tryPromise(() => harness.pg.exec(`SET ROLE ${role}`)),
      () =>
        DbService.pipe(
          Effect.provide(DbService.layerPglite(harness.pg, { tenantRlsTables: [table] })),
          Effect.exit,
        ),
      () => Effect.tryPromise(() => harness.pg.exec('RESET ROLE')).pipe(Effect.orDie),
    )

  it.effect('显式启用时拒绝超级用户与 BYPASSRLS 角色，默认模式可启动', () =>
    Effect.gen(function* () {
      yield* DbService.pipe(Effect.provide(harness.dbLayer))
      const superuser = yield* DbService.pipe(
        Effect.provide(DbService.layerPglite(harness.pg, { tenantRlsTables: [target] })),
        Effect.exit,
      )
      const bypass = yield* startAs('rls_bypass_test', target)
      for (const exit of [superuser, bypass]) {
        assert.include(Cause.squash(requireFailureCause(exit)), {
          code: 'INTERNAL_SERVER_ERROR',
          why: '多租户启动校验失败：运行角色必须为 NOSUPERUSER 且 NOBYPASSRLS',
        })
      }
    }),
  )

  it.effect('拒绝未启用 RLS 或缺失的目标表，非特权角色可启动已启用的表', () =>
    Effect.gen(function* () {
      for (const table of ['public.params', 'public.missing_rls_table']) {
        const exit = yield* startAs('app_user', table)
        assert.include(Cause.squash(requireFailureCause(exit)), {
          code: 'INTERNAL_SERVER_ERROR',
          why: `多租户启动校验失败：以下目标表的 RLS 未生效：${table}`,
        })
      }
      assert.isTrue(Exit.isSuccess(yield* startAs('app_user', target)))
    }),
  )
})

function requireFailureCause<A, E>(exit: Exit.Exit<A, E>): Cause.Cause<E> {
  if (Exit.isSuccess(exit)) {
    throw new Error('期望 Effect 失败，但实际返回成功')
  }
  return exit.cause
}

describe('infra/db.layer（PGlite 非特权快照、SAVEPOINT、跨 Fiber 拦截、SQLSTATE 与 Opt-in RLS）', () => {
  let harness: PgliteTestHarness
  const tenantA = '0195b4e2-0000-7000-8000-aaaaaaaaaaaa'
  const tenantB = '0195b4e2-0000-7000-8000-bbbbbbbbbbbb'

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })

  afterAll(async () => {
    await harness.close()
  })

  it('清理 public 表时支持名称中的双引号', async () => {
    await harness.pg.exec('CREATE TABLE "quoted""table" (id integer)')
    try {
      await harness.pg.exec('INSERT INTO "quoted""table" VALUES (1)')
      await harness.truncateAllTables()
      const result = await harness.pg.query('SELECT id FROM "quoted""table"')
      assert.deepStrictEqual(result.rows, [])
    } finally {
      await harness.pg.exec('DROP TABLE "quoted""table"')
    }
  })

  it('从 Drizzle Cause 与 SqlError.reason.cause 还原 SQLSTATE 和约束', () => {
    const error = new SqlError({
      reason: new UniqueViolation({
        constraint: 'sample_unique',
        cause: { code: '23505', constraint: 'sample_unique', table: 'sample' },
      }),
    })
    const mapped = mapPgError({ cause: Cause.fail(error) })
    assert.strictEqual(mapped.code, 'UNIQUE_VIOLATION')
    assert.include(mapped.why, 'sample_unique')
  })

  it('仅真实匹配的唯一冲突可触发两步验证冲突，诊断和序列化均不保留原值', () => {
    const constraint = 'two_factor_user_id_uq'
    const sentinel = 'synthetic-secret@example.test'
    for (const [code, name, expected] of [
      ['23505', constraint, constraint],
      ['23505', 'other_uq', undefined],
      ['23505', sentinel, undefined],
      ['23503', constraint, undefined],
      ['40001', constraint, undefined],
      ['40P01', constraint, undefined],
      [undefined, undefined, undefined],
    ] as const) {
      const cause = Object.assign(new Error(sentinel), { code, constraint: name, table: sentinel })
      const raw = new Error(`SQL: ${sentinel}`, { cause })
      const error = mapPgError(raw)
      assert.strictEqual(pgUniqueConstraint(mapPgUniqueViolation(raw), constraint), expected)
      assert.strictEqual(pgUniqueConstraint(error, constraint), expected)
      assert.isUndefined(error.cause)
      assert.notInclude(JSON.stringify(error), sentinel)
      assert.notInclude(Cause.pretty(Cause.fail(error)), sentinel)
    }
  })

  const probe = pgTable('adapter_roundtrip', {
    id: uuid().primaryKey().defaultRandom(),
    parent: uuid(),
    active: boolean().notNull(),
    payload: jsonb().notNull(),
    instant: pgInstant('instant').notNull(),
    stamp: pgDateTimestamp('stamp').notNull(),
  })
  const relations = defineRelations({ probe }, (r) => ({
    probe: { owner: r.one.probe({ from: r.probe.parent, to: r.probe.id }) },
  }))
  const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']
  const layers = [
    ['PGlite', () => harness.dbLayer],
    ...(pgUrl ? [['PostgreSQL', () => DbService.layerPostgres(pgUrl, { max: 1 })] as const] : []),
  ] as const
  for (const [backend, getLayer] of layers) {
    it.effect(`${backend} SQL 异常只保留状态码，Cause 不含绑定值和 SQL`, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const sentinel = 'synthetic-invalid-number'
        const error = yield* Effect.flip(
          db.executeRows(sql`select ${sentinel}::integer as synthetic_column`),
        )
        assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
        const summary = Cause.pretty(Cause.fail(error))
        assert.notInclude(summary, sentinel)
        assert.notInclude(summary, 'synthetic_column')
        assert.include(error.why, '22P02')
        assert.isUndefined(error.cause)
      }).pipe(Effect.provide(getLayer())),
    )
    it.effect(`${backend} 顶层提交返回 ROLLBACK 时丢弃钩子并归还可用连接`, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        let calls = 0
        const exit = yield* Effect.exit(
          db.withTransaction(
            Effect.gen(function* () {
              yield* db.onAfterCommit(
                Effect.sync(() => {
                  calls += 1
                }),
              )
              yield* db.executeRows(sql`SELECT 1 / 0`).pipe(Effect.ignore)
            }),
          ),
        )
        assert.include(Cause.squash(requireFailureCause(exit)), { code: 'INTERNAL_SERVER_ERROR' })
        const rows = yield* db.withTransaction(db.executeRows(sql`SELECT 1 AS value`))
        assert.deepStrictEqual(rows, [{ value: 1 }])
        assert.strictEqual(calls, 0)
      }).pipe(Effect.provide(getLayer())),
    )
    it.effect(`${backend} 子保存点恢复后提交钩子可再次借用唯一连接`, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const calls: string[] = []
        yield* db.withTransaction(
          Effect.gen(function* () {
            const aborted = yield* Effect.exit(
              db.withTransaction(
                Effect.gen(function* () {
                  yield* db.onAfterCommit(
                    Effect.sync(() => {
                      calls.push('子事务')
                    }),
                  )
                  yield* db.executeRows(sql`SELECT 1 / 0`).pipe(Effect.ignore)
                }),
              ),
            )
            assert.isTrue(Exit.isFailure(aborted))
            assert.deepEqual(yield* db.executeRows(sql`SELECT 1 AS value`), [{ value: 1 }])
            yield* db.onAfterCommit(
              Effect.gen(function* () {
                const rows = yield* db.withTransaction(
                  db.executeRows<{ value: string }>(sql`SELECT '已提交' AS value`),
                )
                calls.push(...rows.map((row) => row.value))
              }),
            )
          }),
        )
        assert.deepEqual(calls, ['已提交'])
      }).pipe(Effect.provide(getLayer())),
    )
    it.effect(`${backend} 单连接业务与认证适配器共用临时表，往返微秒、关联 JSON、Date 与事务`, () =>
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.executeRows(
          sql`CREATE TEMP TABLE adapter_roundtrip (id uuid primary key default uuidv7(), parent uuid, active boolean not null, payload jsonb not null, instant timestamptz not null, stamp timestamptz not null)`,
        )
        if (backend === 'PGlite') {
          yield* db.executeRows(
            sql`GRANT SELECT,INSERT,UPDATE,DELETE ON adapter_roundtrip TO app_user`,
          )
        }
        const instant = Temporal.Instant.fromEpochNanoseconds(1790000000123456000n)
        const stamp = instantToDate(instant)
        const [parent] = yield* db.withTransaction(
          db.use((d) =>
            d
              .insert(probe)
              .values({ active: true, payload: { k: 1 }, instant, stamp })
              .returning(),
          ),
        )
        assert.isDefined(parent)
        assert.strictEqual(parent.instant.epochNanoseconds, instant.epochNanoseconds)
        assert.strictEqual(parent.stamp.getTime(), stamp.getTime())
        const adapter = db.createAdapterDb(relations)
        yield* Effect.tryPromise(async () => {
          const child = await adapter.transaction(async (tx) => {
            const [row] = await tx
              .insert(probe)
              .values({ ...parent, id: undefined, parent: parent.id })
              .returning()
            assert.isDefined(row)
            return row
          })
          const joined = await adapter.query.probe.findFirst({
            where: { id: child.id },
            with: { owner: true },
          })
          assert.deepEqual(joined?.owner?.payload, { k: 1 })
          assert.strictEqual(joined?.owner?.stamp.getTime(), stamp.getTime())
          const [updated] = await adapter
            .update(probe)
            .set({ active: false })
            .where(eq(probe.id, child.id))
            .returning()
          assert.isDefined(updated)
          assert.strictEqual(updated.active, false)
          await adapter.delete(probe).where(eq(probe.id, child.id))
          assert.lengthOf(await adapter.select().from(probe), 1)
        })
      }).pipe(Effect.provide(getLayer())),
    )
  }

  it.effect('同 Fiber 嵌套 withTransaction 自动开子 SAVEPOINT：子事务回滚不影响外层提交', () =>
    Effect.gen(function* () {
      const db = yield* DbService

      yield* harness.runInRollbackTx(({ flushAfterCommit }) =>
        Effect.gen(function* () {
          const hooksFired: string[] = []

          yield* db.withTransaction(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d.insert(params).values({
                  key: 'tx.outer',
                  name: '外层参数',
                  value: '1',
                }),
              )
              yield* db.onAfterCommit(
                Effect.sync(() => {
                  hooksFired.push('outer')
                }),
              )

              // 子事务故意失败，必须仅回滚到 SAVEPOINT，保留 tx.outer
              const innerExit = yield* Effect.exit(
                db.withTransaction(
                  Effect.gen(function* () {
                    yield* db.use((d) =>
                      d.insert(params).values({
                        key: 'tx.inner',
                        name: '内层失败参数',
                        value: '2',
                      }),
                    )
                    return yield* Effect.fail('INNER_BOOM')
                  }),
                ),
              )
              assert.isTrue(Exit.isFailure(innerExit))
            }),
          )

          const rows = yield* db.use((d) => d.select().from(params))
          assert.deepStrictEqual(
            rows.map((r) => r.key),
            ['tx.outer'],
          )

          // 外层回滚模式下，通过显式 flushAfterCommit() 校验提交后钩子
          assert.deepStrictEqual(hooksFired, [])
          yield* flushAfterCommit
          assert.deepStrictEqual(hooksFired, ['outer'])
        }),
      )

      // 外层测试事务已自动回滚，数据表保持干净
      const remaining = yield* db.use((d) => d.select().from(params))
      assert.strictEqual(remaining.length, 0)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('间接外发在事务内被拦截，提交后才执行且回滚时丢弃', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      let calls = 0
      const send = assertOutsideTransaction('测试外发').pipe(
        Effect.andThen(
          Effect.sync(() => {
            calls++
          }),
        ),
      )
      const blocked = yield* Effect.exit(db.withTransaction(send))
      assert.match(String(Cause.squash(requireFailureCause(blocked))), /事务内禁止执行 测试外发/)
      yield* Effect.flip(
        db.withTransaction(db.onAfterCommit(send).pipe(Effect.andThen(Effect.fail('回滚')))),
      )
      assert.strictEqual(calls, 0)
      yield* db.withTransaction(db.onAfterCommit(send))
      assert.strictEqual(calls, 1)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect(
    '跨并发 Fiber 触碰同一已开启的 CurrentTx 立即 fail-fast 抛 CrossFiberTransactionDefect',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService

        const childExit = yield* db.withTransaction(
          Effect.gen(function* () {
            const child = yield* Effect.forkChild(db.use((d) => d.select().from(params)))
            return yield* Fiber.await(child)
          }),
        )

        const defect = Cause.squash(requireFailureCause(childExit))
        assert.isTrue(defect instanceof CrossFiberTransactionDefect)
      }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('PG SQLSTATE 23505 / 23503 / 40001 / 40P01 准确映射至 ERROR_CATALOG AppError', () =>
    Effect.gen(function* () {
      const db = yield* DbService

      yield* harness.runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* db.use((d) =>
            d.insert(params).values({ key: 'dup.key', name: '唯一键', value: 'a' }),
          )

          // 23505 唯一约束冲突 -> 409 UNIQUE_VIOLATION（嵌套 SAVEPOINT 防止外层事务进入 25P02 中止态）
          const dupExit = yield* Effect.exit(
            db.withTransaction(
              db.use((d) =>
                d.insert(params).values({ key: 'dup.key', name: '重复键', value: 'b' }),
              ),
            ),
          )
          const dupErr = Cause.squash(requireFailureCause(dupExit)) as {
            code: string
            status: number
          }
          assert.strictEqual(dupErr.code, 'UNIQUE_VIOLATION')
          assert.strictEqual(dupErr.status, 409)

          // 23503 外键约束冲突 -> 422 DEPENDENCY_IN_USE
          const fkExit = yield* Effect.exit(
            db.withTransaction(
              db.use((d) =>
                d.insert(dictItems).values({
                  dictTypeId: '0195b4e2-0000-7000-8000-ffffffffffff',
                  value: 'x',
                  label: '孤儿字典项',
                }),
              ),
            ),
          )
          const fkErr = Cause.squash(requireFailureCause(fkExit)) as {
            code: string
            status: number
          }
          assert.strictEqual(fkErr.code, 'DEPENDENCY_IN_USE')
          assert.strictEqual(fkErr.status, 422)
        }),
      )

      // 40001 / 40P01 序列化冲突与死锁映射断言
      const serialErr = mapPgError({ code: '40001' })
      assert.strictEqual(serialErr.code, 'OPTIMISTIC_LOCK_CONFLICT')
      assert.strictEqual(serialErr.status, 409)

      const deadlockErr = mapPgError({ code: '40P01' })
      assert.strictEqual(deadlockErr.code, 'OPTIMISTIC_LOCK_CONFLICT')
      assert.strictEqual(deadlockErr.status, 409)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('顶层事务吞掉唯一约束错误后提交失败，丢弃钩子且连接可复用', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      let calls = 0
      const insert = db.use((d) =>
        d.insert(params).values({ key: 'tx.aborted', name: '验证顶层回滚', value: '1' }),
      )
      const readKeys = db.use((d) => d.select({ key: params.key }).from(params))

      const exit = yield* Effect.exit(
        db.withTransaction(
          Effect.gen(function* () {
            yield* insert
            yield* db.onAfterCommit(
              Effect.sync(() => {
                calls += 1
              }),
            )
            yield* insert.pipe(
              Effect.tapError((error) =>
                Effect.sync(() => assert.strictEqual(error.code, 'UNIQUE_VIOLATION')),
              ),
              Effect.ignore,
            )
            return '业务已返回'
          }),
        ),
      )

      assert.include(Cause.squash(requireFailureCause(exit)), {
        code: 'INTERNAL_SERVER_ERROR',
        why: '顶层事务提交失败，数据库返回命令标签 ROLLBACK',
      })
      assert.strictEqual(calls, 0)
      assert.deepStrictEqual(yield* readKeys, [])
      yield* db.withTransaction(insert)
      assert.deepStrictEqual(yield* readKeys, [{ key: 'tx.aborted' }])
      assert.strictEqual(calls, 0)
    }).pipe(
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
      Effect.provide(harness.dbLayer),
    ),
  )

  it.effect('模式 B（真提交 + TRUNCATE 清理）：提交成功自动触发 onAfterCommit，回滚绝不触发', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const fired: string[] = []

      yield* Effect.gen(function* () {
        // 真提交事务：onAfterCommit 自动执行
        yield* db.withTransaction(
          Effect.gen(function* () {
            yield* db.use((d) =>
              d.insert(params).values({ key: 'real.commit', name: '真提交参数', value: 'ok' }),
            )
            yield* db.onAfterCommit(
              Effect.sync(() => {
                fired.push('committed')
              }),
            )
          }),
        )
        assert.deepStrictEqual(fired, ['committed'])

        // 失败回滚事务：onAfterCommit 严禁执行
        const failedExit = yield* Effect.exit(
          db.withTransaction(
            Effect.gen(function* () {
              yield* db.onAfterCommit(
                Effect.sync(() => {
                  fired.push('should-never-run')
                }),
              )
              return yield* Effect.fail('ROLLBACK_ME')
            }),
          ),
        )
        assert.isTrue(Exit.isFailure(failedExit))
        assert.deepStrictEqual(fired, ['committed'])
      }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))

      const afterTruncate = yield* db.use((d) => d.select().from(params))
      assert.strictEqual(afterTruncate.length, 0)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('Opt-in PG RLS 回归：未设置租户时返回空结果，并隔离租户读写', () =>
    Effect.gen(function* () {
      const db = yield* DbService

      yield* assertTenantIsolation({
        // 以表所有者预置夹具，业务读写由非特权角色执行。
        seed: ({ tenantA, tenantB }) =>
          Effect.tryPromise(() =>
            harness.pg.query(
              'INSERT INTO "rls_opt_in_records" ("tenant_id", "label") VALUES ($1, $2), ($3, $4)',
              [tenantA, '租户 A 机密', tenantB, '租户 B 机密'],
            ),
          ).pipe(Effect.asVoid),
        readVisible: () =>
          db.use((d) => d.select({ label: rlsOptInRecords.label }).from(rlsOptInRecords)),
        expectedA: [{ label: '租户 A 机密' }],
        expectedB: [{ label: '租户 B 机密' }],
        attemptCrossTenantWrite: ({ foreignTenantId }) =>
          db.use((d) =>
            d.insert(rlsOptInRecords).values({ tenantId: foreignTenantId, label: '跨租户写入' }),
          ),
      }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('withTenant 拒绝空串和非法 UUID', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      for (const tenantId of ['', 'invalid-uuid']) {
        const exit = yield* Effect.exit(db.withTenant(tenantId, Effect.die('租户程序不应执行')))
        assert.include(Cause.squash(requireFailureCause(exit)), { code: 'VALIDATION_ERROR' })
      }
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('withTenant 规范化大写 UUID，同租户保存点回滚后仍可提交外层写入', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const insert = (label: string) =>
        db.use((d) => d.insert(rlsOptInRecords).values({ tenantId: tenantA, label }))
      const read = db.use((d) =>
        d
          .select({ label: rlsOptInRecords.label })
          .from(rlsOptInRecords)
          .orderBy(rlsOptInRecords.label),
      )

      yield* db.withTenant(
        tenantA.toUpperCase(),
        Effect.gen(function* () {
          const settings = yield* db.executeRows(
            sql`SELECT current_setting(${TENANT_SETTING_KEY}) AS tenant_id`,
          )
          assert.deepStrictEqual(settings, [{ tenant_id: tenantA }])
          yield* insert('outer')

          const rolledBack = yield* Effect.exit(
            db.withTenant(
              tenantA,
              insert('discarded').pipe(Effect.andThen(Effect.fail('子事务回滚'))),
            ),
          )
          assert.strictEqual(Cause.squash(requireFailureCause(rolledBack)), '子事务回滚')
          yield* db.withTenant(tenantA, insert('nested'))
        }),
      )

      assert.deepStrictEqual(yield* db.withTransaction(read), [])
      assert.deepStrictEqual(yield* db.withTenant(tenantA, read), [
        { label: 'nested' },
        { label: 'outer' },
      ])
    }).pipe(
      Effect.ensuring(Effect.promise(() => harness.truncateAllTables())),
      Effect.provide(harness.dbLayer),
    ),
  )

  it.effect('withTenant 允许通过 localSettings 绑定的同租户事务重入', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const result = yield* db.withTransaction(db.withTenant(tenantA, Effect.succeed('同租户')), {
        localSettings: { [TENANT_SETTING_KEY]: tenantA.toUpperCase() },
      })
      assert.strictEqual(result, '同租户')
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('withTenant 拒绝在租户事务中嵌套其他租户', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const inner = db.withTenant(tenantB, Effect.die('租户程序不应执行'))
      const exit = yield* db.withTenant(tenantA, Effect.exit(inner))
      assert.include(Cause.squash(requireFailureCause(exit)), {
        code: 'UNPROCESSABLE_ENTITY',
        message: '禁止在租户事务内嵌套其他租户事务',
      })
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('withTenant 拒绝在普通事务中嵌套租户事务', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const inner = db.withTenant(tenantA, Effect.die('租户程序不应执行'))
      const exit = yield* db.withTransaction(Effect.exit(inner))
      assert.include(Cause.squash(requireFailureCause(exit)), {
        code: 'UNPROCESSABLE_ENTITY',
        message: '非租户事务内禁止开启租户事务',
      })
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('COMMIT 窗口收到 Fiber 中断时，事务仍落库且全部 onAfterCommit 钩子不得跳过', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const hooksFired: string[] = []

      let onCommitEntered!: () => void
      const commitEntered = new Promise<void>((resolve) => {
        onCommitEntered = resolve
      })
      let releaseCommit!: () => void
      const commitGate = new Promise<void>((resolve) => {
        releaseCommit = resolve
      })

      const originalExec = harness.pg.exec.bind(harness.pg)
      harness.pg.exec = (async (sqlText: string) => {
        if (sqlText === 'COMMIT') {
          onCommitEntered()
          await commitGate
        }
        return originalExec(sqlText)
      }) as typeof harness.pg.exec

      yield* Effect.gen(function* () {
        const txFiber = yield* Effect.forkChild(
          db.withTransaction(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d.insert(params).values({
                  key: 'tx.commit_interrupt',
                  name: 'COMMIT 中断回归参数',
                  value: 'committed',
                }),
              )
              yield* db.onAfterCommit(
                Effect.sync(() => {
                  hooksFired.push('hook-1')
                }),
              )
              yield* db.onAfterCommit(
                Effect.sync(() => {
                  hooksFired.push('hook-2')
                }),
              )
            }),
          ),
        )

        // 等待事务进入 COMMIT 不可中断窗口后发起 Fiber 中断
        yield* Effect.promise(() => commitEntered)
        const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(txFiber))
        yield* Effect.yieldNow

        releaseCommit()
        yield* Fiber.await(interruptFiber)
        yield* Fiber.await(txFiber)

        // COMMIT 已成功落库，两个提交后钩子必须完整执行
        assert.deepStrictEqual(hooksFired, ['hook-1', 'hook-2'])
        const persisted = yield* db.use((d) => d.select().from(params))
        assert.deepStrictEqual(
          persisted.map((row) => row.key),
          ['tx.commit_interrupt'],
        )
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            harness.pg.exec = originalExec
            yield* Effect.promise(() => harness.truncateAllTables())
          }),
        ),
      )
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('保存点不能提升隔离级别，外层已开启可重复读时允许显式或隐式继承', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const options = { isolationLevel: 'repeatable read' } as const
      let runs = 0
      const inner = db.withTransaction(
        Effect.sync(() => ++runs),
        options,
      )
      const rejected = yield* db.withTransaction(Effect.exit(inner))
      assert.include(Cause.squash(requireFailureCause(rejected)), { code: 'UNPROCESSABLE_ENTITY' })
      assert.equal(runs, 0)
      assert.equal(yield* db.withTransaction(db.withTransaction(inner), options), 1)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('显式分组最多并发五项，整组等待超过单项时限后仍执行余项，再进入下一组', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const event = createWideEventCollector({ kind: 'http', traceId: 'batch', startedAtMs: 0 })
      const hook = Spy.effect((index: number) => {
        if (index < 5) {
          return Effect.never
        }
        if (index === 5) {
          return Effect.die('本项失败')
        }
        return Effect.void
      })
      const hooks = Array.from({ length: 7 }, (_, index) => hook(index))
      const tx = yield* Effect.forkChild(
        withWideEvent(
          event,
          db.withTransaction(
            Effect.gen(function* () {
              yield* db.onAfterCommit(hooks)
              yield* db.onAfterCommit(hook(7))
            }),
          ),
        ),
      )
      yield* Spy.awaitRuns(hook, 5)
      assert.lengthOf(Spy.runs(hook), 5)
      yield* TestClock.adjust(AFTER_COMMIT_HOOK_TIMEOUT_MS + 10)
      yield* Fiber.join(tx)
      const runs = Spy.runs(hook)
      const started = runs.map(({ args: [index] }) => index)
      assert.deepStrictEqual(
        started.toSorted((a, b) => a - b),
        [0, 1, 2, 3, 4, 5, 6, 7],
      )
      assert.strictEqual(started.at(-1), 7)
      for (const {
        args: [index],
        exit,
      } of runs) {
        assert.isDefined(exit)
        if (index < 5) {
          assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        } else if (index === 5) {
          assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
        } else {
          assert.isTrue(Exit.isSuccess(exit))
        }
      }
      const fields = event.finalize(6000).fields
      assert.strictEqual(fields.afterCommitHookTimeoutCount, 5)
      assert.strictEqual(fields.afterCommitHookFailureCount, 1)
      assert.isAtLeast(Number(fields.afterCommitDurationMs), AFTER_COMMIT_HOOK_TIMEOUT_MS)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('BEGIN 长时间等待后失败，不记录慢事务', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const event = createWideEventCollector({ kind: 'http', traceId: 'no-begin', startedAtMs: 0 })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      using exec = vi.spyOn(harness.pg, 'exec').mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        throw new Error('模拟开启事务失败')
      })
      const transaction = yield* Effect.forkChild(
        withWideEvent(event, db.withTransaction(Effect.void)),
      )
      yield* Effect.promise(() => entered.promise)
      yield* TestClock.adjust(500)
      release.resolve()
      assert.isTrue(Exit.isFailure(yield* Fiber.await(transaction)))
      assert.strictEqual(exec.mock.calls[0]?.[0], 'BEGIN')
      assert.strictEqual(event.finalize(500).txDurationMs, 0)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('排队等待连接不计入事务耗时，提交后等待也不计入', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const acquired = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const first = yield* Effect.forkChild(
        db.withTransaction(
          Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      )
      yield* Deferred.await(acquired)
      const event = createWideEventCollector({ kind: 'http', traceId: 'queue', startedAtMs: 0 })
      const second = yield* Effect.forkChild(
        withWideEvent(event, db.withTransaction(db.onAfterCommit(Effect.void))),
        { startImmediately: true },
      )
      yield* TestClock.adjust(500)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.strictEqual(event.finalize(500).txDurationMs, 0)
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect('单条 onAfterCommit 钩子超时或失败均不阻塞后续钩子，并记录宽事件告警字段', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const hooksFired: string[] = []
      const hangingHookStarted = yield* Deferred.make<void>()
      const wideEvent = createWideEventCollector({
        kind: 'http',
        traceId: 'trace-after-commit-timeout',
        startedAtMs: 1_000,
      })

      yield* Effect.gen(function* () {
        const txFiber = yield* Effect.forkChild(
          withWideEvent(
            wideEvent,
            db.withTransaction(
              Effect.gen(function* () {
                yield* db.use((d) =>
                  d.insert(params).values({
                    key: 'tx.hook_timeout',
                    name: '提交后钩子超时回归参数',
                    value: 'ok',
                  }),
                )
                yield* db.onAfterCommit(
                  Effect.gen(function* () {
                    yield* Deferred.succeed(hangingHookStarted, undefined)
                    return yield* Effect.never
                  }),
                )
                yield* db.onAfterCommit(
                  Effect.sync(() => {
                    hooksFired.push('after-timeout')
                  }),
                )
                yield* db.onAfterCommit(Effect.fail(new Error('hook-first')))
                yield* db.onAfterCommit(Effect.fail(new Error('hook-boom')))
                yield* db.onAfterCommit(
                  Effect.sync(() => {
                    hooksFired.push('after-error')
                  }),
                )
              }),
            ),
          ),
        )

        // 等待卡死的第 1 条钩子启动后推进 TestClock 触发有界超时
        yield* Deferred.await(hangingHookStarted)
        yield* TestClock.adjust(AFTER_COMMIT_HOOK_TIMEOUT_MS + 100)
        yield* Fiber.join(txFiber)

        assert.deepStrictEqual(hooksFired, ['after-timeout', 'after-error'])
        const finalized = wideEvent.finalize(1_500)
        assert.strictEqual(finalized.fields.afterCommitHookTimedOut, true)
        assert.strictEqual(finalized.fields.afterCommitHookTimeoutMs, AFTER_COMMIT_HOOK_TIMEOUT_MS)
        assert.strictEqual(finalized.fields.afterCommitHookFailureCount, 2)
        assert.strictEqual(finalized.fields.afterCommitHookTimeoutCount, 1)
        assert.include(JSON.stringify(finalized.fields.afterCommitHookErrors), 'hook-first')
        assert.include(JSON.stringify(finalized.fields.afterCommitHookErrors), 'hook-boom')
        assert.strictEqual(finalized.txDurationMs, 0)
        assert.strictEqual(finalized.fields.afterCommitHookFailed, true)
      }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))
    }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect(
    '嵌套 SAVEPOINT 内 SQL 报错被吞掉进入 25P02 导致 RELEASE SAVEPOINT 失败时：截断子钩子并回滚子保存点，外层事务仍可正常提交',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const outerHook = Spy.effect(Effect.void)
        const innerHook = Spy.effect(Effect.void)

        yield* Effect.gen(function* () {
          yield* db.withTransaction(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d.insert(params).values({
                  key: 'tx.outer.survive',
                  name: '外层保留参数',
                  value: 'outer-ok',
                }),
              )
              yield* db.onAfterCommit(outerHook)

              // 子事务先写数据并注册提交后钩子，随后触发 SQL 错误（23505）却被业务吞错返回成功；
              // 此时 PG 连接已进入 25P02 中止态，RELEASE SAVEPOINT 必败
              const innerExit = yield* Effect.exit(
                db.withTransaction(
                  Effect.gen(function* () {
                    yield* db.use((d) =>
                      d.insert(params).values({
                        key: 'tx.inner.rolled_back',
                        name: '内层应回滚参数',
                        value: 'inner',
                      }),
                    )
                    yield* db.onAfterCommit(innerHook)
                    // 故意触发 23505 唯一冲突并吞错返回成功，使子保存点停留在 25P02 状态
                    yield* db
                      .use((d) =>
                        d.insert(params).values({
                          key: 'tx.outer.survive',
                          name: '重复键触发 25P02',
                          value: 'dup',
                        }),
                      )
                      .pipe(Effect.ignore)
                    return 'swallowed-error'
                  }),
                ),
              )

              assert.isTrue(Exit.isFailure(innerExit))

              // 外层事务必须已从 25P02 恢复，可继续执行后续 SQL 并提交
              yield* db.use((d) =>
                d.insert(params).values({
                  key: 'tx.outer.after_recovery',
                  name: '外层恢复后写入参数',
                  value: 'recovered',
                }),
              )
            }),
          )

          // 仅外层数据落库，内层数据已回滚；仅外层钩子执行，内层钩子已截断
          const rows = yield* db.use((d) => d.select().from(params))
          assert.deepStrictEqual(rows.map((r) => r.key).toSorted(), [
            'tx.outer.after_recovery',
            'tx.outer.survive',
          ])
          assert.deepStrictEqual(
            Spy.runs(outerHook).map(({ exit }) => exit?._tag),
            ['Success'],
          )
          assert.isEmpty(Spy.runs(innerHook))
        }).pipe(Effect.ensuring(Effect.promise(() => harness.truncateAllTables())))
      }).pipe(Effect.provide(harness.dbLayer)),
  )

  it.effect(
    'RELEASE SAVEPOINT 直接抛出约束错误时：不掩盖原始错误、截断子钩子并尽力回滚释放子保存点',
    () =>
      Effect.gen(function* () {
        const db = yield* DbService
        const hooksFired: string[] = []
        const executedStatements: string[] = []

        const originalExec = harness.pg.exec.bind(harness.pg)
        let injectedReleaseFailure = false
        harness.pg.exec = (async (sqlText: string) => {
          executedStatements.push(sqlText)
          if (!injectedReleaseFailure && sqlText === 'RELEASE SAVEPOINT sp_1') {
            injectedReleaseFailure = true
            const deferredErr = Object.assign(new Error('模拟延迟唯一约束违背'), {
              code: '23505',
              table: 'params',
              constraint: 'params_key_unique',
            })
            throw deferredErr
          }
          return originalExec(sqlText)
        }) as typeof harness.pg.exec

        yield* Effect.gen(function* () {
          yield* db.withTransaction(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d.insert(params).values({
                  key: 'tx.outer.deferred',
                  name: '外层参数',
                  value: 'ok',
                }),
              )
              yield* db.onAfterCommit(
                Effect.sync(() => {
                  hooksFired.push('outer-deferred')
                }),
              )

              const innerExit = yield* Effect.exit(
                db.withTransaction(
                  Effect.gen(function* () {
                    yield* db.use((d) =>
                      d.insert(params).values({
                        key: 'tx.inner.deferred',
                        name: '内层应回滚参数',
                        value: 'rollback-me',
                      }),
                    )
                    yield* db.onAfterCommit(
                      Effect.sync(() => {
                        hooksFired.push('inner-deferred-should-never-fire')
                      }),
                    )
                    return 'ok'
                  }),
                ),
              )

              const releaseErr = Cause.squash(requireFailureCause(innerExit)) as {
                code: string
                status: number
              }
              assert.strictEqual(releaseErr.code, 'UNIQUE_VIOLATION')
              assert.strictEqual(releaseErr.status, 409)
            }),
          )

          assert.deepStrictEqual(hooksFired, ['outer-deferred'])
          const rows = yield* db.use((d) => d.select().from(params))
          assert.deepStrictEqual(
            rows.map((r) => r.key),
            ['tx.outer.deferred'],
          )
          assert.isTrue(executedStatements.includes('ROLLBACK TO SAVEPOINT sp_1'))
          assert.strictEqual(
            executedStatements.filter((s) => s === 'RELEASE SAVEPOINT sp_1').length,
            2,
          )
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              harness.pg.exec = originalExec
              yield* Effect.promise(() => harness.truncateAllTables())
            }),
          ),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
  )
})
