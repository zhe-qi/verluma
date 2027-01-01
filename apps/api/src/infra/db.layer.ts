import * as PgClient from '@effect/sql-pg/PgClient'
import type { PGlite } from '@electric-sql/pglite'
import { type AnyRelations, type EmptyRelations, type SQLWrapper } from 'drizzle-orm'
import { type EffectPgDatabase, makeWithDefaults } from 'drizzle-orm/effect-postgres'
import { type PgAsyncDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { Cause, Clock, Context, Effect, Exit, Layer, Option, Redacted } from 'effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import type { Base } from 'effect/sql/SqlClient'
import { isSqlError } from 'effect/sql/SqlError'

import { appError, AppError, type TaggedAppErrorShape } from '#shared/errors'
import { UuidSchema } from '@verluma/contract'
import { TENANT_SETTING_KEY } from '@verluma/db/columns'
import { assertMigrationHistory, readRequiredMigrations } from '@verluma/db/migration-history'
import {
  CurrentWideEvent,
  HealthRegistry,
  recordWideEventDbQuery,
  type WideEventCollector,
  recordWideEventTx,
} from '@verluma/runtime'

import { resolveMigrationsDir } from '../migration-directory.ts'
import { createPgAdapterDb } from './pg-async-adapter.ts'
import { makePgTypes, pgCodecs } from './pg-timestamp.ts'

export type DrizzleDb = EffectPgDatabase<EmptyRelations>

type AfterCommitHook = Effect.Effect<void, unknown>
type AfterCommitEntry = AfterCommitHook | readonly AfterCommitHook[]

/**
 * 当前 Fiber 绑定的活跃事务状态。
 * 记录归属 `ownerFiberId`：同 Fiber 嵌套 `withTransaction` 可重入开子 `SAVEPOINT`，
 * 跨并发 Fiber 触碰同一已开启事务直接 fail-fast 抛 Defect，杜绝连接死锁与 SAVEPOINT 错序。
 */
interface ActiveTxState {
  readonly isolationLevel?: TransactionOptions['isolationLevel']
  readonly ownerFiberId: number
  readonly tenantId?: string
  readonly savepointCounter: { current: number }
  readonly afterCommitHooks: AfterCommitEntry[]
}

export const CurrentTx = Context.Reference<ActiveTxState | undefined>('@verluma/api/CurrentTx', {
  defaultValue: () => undefined,
})

/** 在执行时检查，构造后交给 onAfterCommit 的延迟操作仍可正常运行。 */
export const assertOutsideTransaction = Effect.fnUntraced(function* (operation: string) {
  if (yield* CurrentTx) {
    return yield* Effect.die(
      new Error(`数据库事务内禁止执行 ${operation}，请移至事务外或通过 onAfterCommit 调用`),
    )
  }
})

export class CrossFiberTransactionDefect extends Error {
  readonly ownerFiberId: number
  readonly callerFiberId: number

  constructor(ownerFiberId: number, callerFiberId: number) {
    super(
      `禁止跨并发 Fiber 共享已开启的数据库事务（CurrentTx 归属 Fiber #${ownerFiberId}，当前调用 Fiber #${callerFiberId}）`,
    )
    this.name = 'CrossFiberTransactionDefect'
    this.ownerFiberId = ownerFiberId
    this.callerFiberId = callerFiberId
  }
}

export interface TransactionOptions {
  /** 仅在最外层事务开始时选择一致性读视图，嵌套保存点继承当前事务的视图。 */
  readonly isolationLevel?: 'repeatable read'
  /** 可选事务级会话变量（如 Opt-in RLS `{ 'app.tenant_id': tenantId }`），经参数化 `set_config(..., true)` 安全注入 */
  readonly localSettings?: Readonly<Record<string, string>>
  /** 可选事务级角色切换（如测试态非特权角色 `app_user`） */
  readonly localRole?: string
}

export interface DbServiceShape {
  /** PostgreSQL 连接池的即时占用与等待数。嵌入式数据库没有连接池。 */
  readonly poolStats?: PgClient.PgClient['poolStats']
  /**
   * 仅供第三方基础设施适配器初始化使用（例如 Better Auth Drizzle Adapter），
   * 业务查询与写入严禁绕过 `use()` 直接触碰本字段。
   */
  readonly adapterDb: PgAsyncDatabase<PgQueryResultHKT, EmptyRelations>
  /**
   * 仅供需要 Drizzle 1.0 Relations v2（`db.query.*` JOIN 查询）的第三方基础设施适配器使用，
   * 复用同一底层连接池（`@effect/sql-pg` / `PGlite`）并绑定适配器专用的 `defineRelations(...)` 元数据，
   * 业务查询与写入严禁绕过 `use()` 直接触碰本方法。
   */
  readonly createAdapterDb: <TRelations extends AnyRelations>(
    relations: TRelations,
  ) => PgAsyncDatabase<PgQueryResultHKT, TRelations>
  /** 执行单次数据库读写；若当前 Fiber 处于事务中则自动复用同一连接，跨 Fiber 立即抛 Defect */
  readonly use: <A, E = unknown, R = never>(
    fn: (db: DrizzleDb) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, AppError, R>
  /** 执行原始 SQL 并统一返回行数组，两种后端均由 Drizzle 返回对象行 */
  readonly executeRows: <TRow = Record<string, unknown>>(
    query: SQLWrapper,
  ) => Effect.Effect<TRow[], AppError>
  /** 开启事务：顶层开真事务，同 Fiber 嵌套自动开子 `SAVEPOINT`，跨 Fiber 立即抛 Defect */
  readonly withTransaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: TransactionOptions,
  ) => Effect.Effect<A, E | AppError, R>
  /** 开启租户事务，仅允许同一租户在当前 Fiber 内通过子保存点重入 */
  readonly withTenant: <A, E, R>(
    tenantId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | AppError, R>
  /** 按注册顺序在提交后执行，回滚丢弃，事务外立即执行。仅显式分组的独立任务有界并发、逐项超时。 */
  readonly onAfterCommit: (effect: AfterCommitEntry) => Effect.Effect<void>
}

interface PgErrorShape {
  readonly code?: unknown
  readonly constraint?: unknown
  readonly table?: unknown
  readonly cause?: unknown
}

function extractPgError(error: unknown): PgErrorShape | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 10 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as PgErrorShape
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return candidate
    }
    current = Cause.isCause(current)
      ? Cause.squash(current)
      : isSqlError(current)
        ? current.reason.cause
        : candidate.cause
  }
  return undefined
}

/** 第三方适配器自行处理异常时仅传递已校验的 SQLSTATE。 */
export function pgSqlState(error: unknown): string | undefined {
  const code = extractPgError(error)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * 统一解包 `@effect/sql-pg`、`PGlite` 与 Drizzle 包装异常中的 PG SQLSTATE 并映射至 `ERROR_CATALOG`。
 */
export function mapPgUniqueViolation(error: unknown): AppError | undefined {
  const violation = extractPgError(error)
  return violation?.code === '23505' ? uniqueViolationError(violation) : undefined
}

// 只在进程内按错误实例关联标识符，避免约束判别信息进入公共错误结构或序列化结果。
const uniqueConstraints = new WeakMap<TaggedAppErrorShape, string>()

export function pgUniqueConstraint<const T extends string>(
  error: TaggedAppErrorShape | undefined,
  ...allowed: readonly T[]
): T | undefined {
  if (error?.code !== 'UNIQUE_VIOLATION') {
    return undefined
  }
  const constraint = uniqueConstraints.get(error)
  return allowed.find((name) => name === constraint)
}

function pgIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 63 && SAFE_PG_IDENT.test(value)
    ? value
    : undefined
}

function uniqueViolationError(violation: PgErrorShape): AppError {
  const constraint = pgIdentifier(violation.constraint)
  // 驱动的 detail 与 Drizzle 包装异常可能包含冲突值和 SQL 参数，不保留原异常。
  const error = appError(
    'UNIQUE_VIOLATION',
    { resource: '数据记录', field: '唯一标识', value: '已存在重复值' },
    { why: `SQLSTATE=23505 operation=write constraint=${constraint ?? 'unknown'}` },
  )
  if (constraint !== undefined) {
    uniqueConstraints.set(error, constraint)
  }
  return error
}

export function mapPgError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error
  }
  if (isSqlError(error) && error.reason.cause instanceof AppError) {
    return error.reason.cause
  }
  const pgErr = extractPgError(error)
  const code = typeof pgErr?.code === 'string' ? pgErr.code : undefined
  if (pgErr?.code === '23505') {
    return uniqueViolationError(pgErr)
  }

  if (code === '23503') {
    const constraint = pgIdentifier(pgErr?.constraint) ?? 'unknown'
    const table = pgIdentifier(pgErr?.table) ?? 'unknown'
    return appError(
      'DEPENDENCY_IN_USE',
      {
        resource: '数据记录',
        dependent: '关联数据',
      },
      {
        why: `PostgreSQL 外键约束冲突（23503: table=${table}, constraint=${constraint}）`,
      },
    )
  }

  if (code === '40001' || code === '40P01') {
    return appError(
      'OPTIMISTIC_LOCK_CONFLICT',
      { resource: '数据' },
      {
        why:
          code === '40001'
            ? 'PostgreSQL 事务序列化冲突（40001）'
            : 'PostgreSQL 检测到死锁（40P01）',
        fix: '请重新读取最新数据后重试',
      },
    )
  }

  return appError('INTERNAL_SERVER_ERROR', undefined, {
    why: code ? `数据库查询执行异常（SQLSTATE=${code}）` : '数据库查询执行异常',
  })
}

/** 单条事务提交后钩子的有界超时（5s），防止外部依赖抖动在不可中断区无限阻塞进程优雅停机 */
export const AFTER_COMMIT_HOOK_TIMEOUT_MS = 5_000

// 同一请求可以分多次提交。计数累加，诊断样本限量，避免大批次故障撑满宽事件。
const hookStats = new WeakMap<
  WideEventCollector,
  {
    failures: number
    timeouts: number
    durationMs: number
    errors: string[]
    timeoutIndexes: string[]
  }
>()

const runHook = Effect.fnUntraced(function* (hook: AfterCommitHook, index: string) {
  const result = yield* hook.pipe(Effect.timeoutOption(AFTER_COMMIT_HOOK_TIMEOUT_MS), Effect.exit)
  if (Exit.isSuccess(result) && Option.isSome(result.value)) {
    return
  }
  const event = yield* CurrentWideEvent
  const stats = event && hookStats.get(event)
  if (Exit.isFailure(result)) {
    const summary = Cause.pretty(result.cause)
    if (stats) {
      stats.failures++
      if (stats.errors.length < 5) {
        stats.errors.push(`#${index} ${summary.slice(0, 512)}`)
      }
      event.addFields({
        afterCommitHookFailed: true,
        afterCommitHookFailureCount: stats.failures,
        afterCommitHookError: stats.errors[0],
        afterCommitHookErrors: stats.errors,
      })
    }
    yield* Effect.logWarning(
      `事务提交后钩子（#${index}）执行失败，已隔离错误继续执行后续钩子：${summary}`,
    )
    return
  }
  if (stats) {
    stats.timeouts++
    if (stats.timeoutIndexes.length < 5) {
      stats.timeoutIndexes.push(index)
    }
    event.addFields({
      afterCommitHookTimedOut: true,
      afterCommitHookTimeoutCount: stats.timeouts,
      afterCommitHookTimeoutMs: AFTER_COMMIT_HOOK_TIMEOUT_MS,
      afterCommitHookTimeoutIndexes: stats.timeoutIndexes,
    })
  }
  yield* Effect.logWarning(
    `事务提交后钩子（#${index}）超过 ${AFTER_COMMIT_HOOK_TIMEOUT_MS}ms 未完成，已中断该钩子并继续执行后续钩子`,
  )
})

const runAfterCommitHooks = Effect.fnUntraced(function* (hooks: readonly AfterCommitEntry[]) {
  if (!hooks.length) {
    return
  }
  const event = yield* CurrentWideEvent
  const stats =
    event &&
    hookStats.getOrInsertComputed(event, () => ({
      failures: 0,
      timeouts: 0,
      durationMs: 0,
      errors: [],
      timeoutIndexes: [],
    }))
  const start = yield* Clock.monotonicTimeNanos
  yield* Effect.forEach(
    hooks,
    (hook, index) =>
      Effect.isEffect(hook)
        ? runHook(hook, String(index + 1))
        : Effect.forEach(hook, (item, i) => runHook(item, `${index + 1}.${i + 1}`), {
            concurrency: 5,
            discard: true,
          }),
    { concurrency: 1, discard: true },
  )
  if (stats) {
    stats.durationMs += Number((yield* Clock.monotonicTimeNanos) - start) / 1_000_000
    event.addField('afterCommitDurationMs', Math.round(stats.durationMs))
  }
}, Effect.uninterruptible)

const SAFE_PG_IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/

function validatePgIdent(name: string, label: string): string {
  if (!SAFE_PG_IDENT.test(name)) {
    throw new Error(`非法的 PostgreSQL ${label} 标识符："${name}"`)
  }
  return name
}

interface DbBackendAdapter {
  readonly rootDb: DrizzleDb
  readonly client: Base
  readonly createAdapterDb: DbServiceShape['createAdapterDb']
}

function buildDbService(
  adapter: DbBackendAdapter,
  defaultOptions?: { readonly defaultLocalRole?: string },
): DbServiceShape {
  const ensureSameFiber = Effect.fnUntraced(function* () {
    const tx = yield* CurrentTx
    if (!tx) {
      return undefined
    }
    const callerFiberId = yield* Effect.fiberId
    if (tx.ownerFiberId !== callerFiberId) {
      return yield* Effect.die(new CrossFiberTransactionDefect(tx.ownerFiberId, callerFiberId))
    }
    return tx
  })

  const { client } = adapter
  const control = (statement: string) =>
    client.unsafe(statement).unprepared.pipe(Effect.mapError(mapPgError))

  const use: DbServiceShape['use'] = (fn) =>
    Effect.gen(function* () {
      yield* ensureSameFiber()
      yield* recordWideEventDbQuery()
      return yield* Effect.mapError(fn(adapter.rootDb), mapPgError)
    })

  const executeRows: DbServiceShape['executeRows'] = <TRow>(query: SQLWrapper) =>
    use((d) => d.execute<TRow & Record<string, unknown>>(query, 'objects'))

  const withTransaction = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: TransactionOptions,
  ): Effect.Effect<A, E | AppError, R> =>
    Effect.gen(function* () {
      const existingTx = yield* ensureSameFiber()

      // 同 Fiber 可重入嵌套事务：自动开子 SAVEPOINT；回滚时自动截断子事务内注册的 afterCommitHooks
      if (existingTx) {
        if (options?.localRole !== undefined || options?.localSettings !== undefined) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: '嵌套子事务（SAVEPOINT）禁止修改事务级角色或租户会话变量，防止污染外层上下文',
          })
        }

        if (options?.isolationLevel && options.isolationLevel !== existingTx.isolationLevel) {
          return yield* appError('UNPROCESSABLE_ENTITY', {
            reason: '嵌套事务不能提升隔离级别，请在最外层事务开启可重复读',
          })
        }
        existingTx.savepointCounter.current += 1
        const spName = `sp_${existingTx.savepointCounter.current}`
        const hookStartIndex = existingTx.afterCommitHooks.length
        const rollbackSavepoint = Effect.gen(function* () {
          // 子 SAVEPOINT 回滚时丢弃子事务注册的提交后钩子，杜绝已回滚副作用误触发
          existingTx.afterCommitHooks.length = hookStartIndex
          yield* control(`ROLLBACK TO SAVEPOINT ${spName}`).pipe(
            Effect.andThen(control(`RELEASE SAVEPOINT ${spName}`)),
            // 忽略原因：保存点清理失败时保留触发回滚的原始错误。
            Effect.ignore,
          )
        })

        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* control(`SAVEPOINT ${spName}`)

            const exit = yield* Effect.exit(restore(effect))
            if (Exit.isSuccess(exit)) {
              const releaseExit = yield* control(`RELEASE SAVEPOINT ${spName}`).pipe(Effect.exit)
              if (Exit.isFailure(releaseExit)) {
                // RELEASE SAVEPOINT 失败（如延迟约束违背或子事务内吞掉 SQL 错进入 25P02）时，
                // 必须同样截断子事务钩子并尽力回滚释放子保存点，防止外层连接残留 25P02 坏状态
                yield* rollbackSavepoint
                return yield* Effect.failCause(releaseExit.cause)
              }
              return exit.value
            }

            yield* rollbackSavepoint
            return yield* Effect.failCause(exit.cause)
          }),
        )
      }

      let startedAt: bigint | undefined
      let endedAt: bigint | undefined
      const localSettings = Object.entries(options?.localSettings ?? {})
      const tenantSetting = localSettings.find(([key]) => key === TENANT_SETTING_KEY)?.[1]
      const tenantId =
        tenantSetting === undefined
          ? undefined
          : (UuidSchema.safeParse(tenantSetting).data ?? tenantSetting)
      const tx: ActiveTxState = {
        isolationLevel: options?.isolationLevel,
        ownerFiberId: yield* Effect.fiberId,
        tenantId,
        savepointCounter: { current: 0 },
        afterCommitHooks: [],
      }
      return yield* client
        .withTransaction(
          Effect.gen(function* () {
            // 驱动已借到连接并完成 BEGIN，连接池排队和启动失败都不计入事务耗时。
            startedAt = yield* Clock.monotonicTimeNanos
            if (options?.isolationLevel === 'repeatable read') {
              yield* control('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            }
            const role = options?.localRole ?? defaultOptions?.defaultLocalRole
            if (role !== undefined) {
              const name = yield* Effect.try({
                try: () => validatePgIdent(role, 'ROLE'),
                catch: mapPgError,
              })
              yield* control(`SET LOCAL ROLE "${name}"`)
            }
            for (const [key, value] of localSettings) {
              yield* client.unsafe('SELECT set_config($1, $2, true)', [key, value])
            }
            const value = yield* Effect.provideService(effect, CurrentTx, tx)
            yield* client.afterCommit(
              Effect.gen(function* () {
                // 连接已经归还，宽事件中的事务耗时不计入外部钩子的等待时间。
                endedAt = yield* Clock.monotonicTimeNanos
                yield* runAfterCommitHooks(tx.afterCommitHooks)
              }),
            )
            return value
          }),
        )
        .pipe(
          Effect.catchIf(isSqlError, (error) => Effect.fail(mapPgError(error))),
          Effect.ensuring(
            Effect.gen(function* () {
              if (startedAt !== undefined) {
                const end = endedAt ?? (yield* Clock.monotonicTimeNanos)
                yield* recordWideEventTx(Number(end - startedAt) / 1_000_000)
              }
            }),
          ),
        )
    })

  const withTenant: DbServiceShape['withTenant'] = Effect.fnUntraced(function* <A, E, R>(
    tenantId: string,
    effect: Effect.Effect<A, E, R>,
  ) {
    const parsed = UuidSchema.safeParse(tenantId)
    if (!parsed.success) {
      return yield* appError('VALIDATION_ERROR', undefined, { why: '租户 ID 必须是合法的 UUID' })
    }
    const normalizedTenantId = parsed.data
    const existingTx = yield* ensureSameFiber()
    if (existingTx === undefined) {
      return yield* withTransaction(effect, {
        localSettings: { [TENANT_SETTING_KEY]: normalizedTenantId },
      })
    }
    if (existingTx.tenantId !== normalizedTenantId) {
      return yield* appError('UNPROCESSABLE_ENTITY', {
        reason:
          existingTx.tenantId === undefined
            ? '非租户事务内禁止开启租户事务'
            : '禁止在租户事务内嵌套其他租户事务',
      })
    }
    return yield* withTransaction(effect)
  })

  const onAfterCommit: DbServiceShape['onAfterCommit'] = (hook) =>
    Effect.gen(function* () {
      const tx = yield* ensureSameFiber()
      if (tx) {
        tx.afterCommitHooks.push(hook)
        return
      }
      yield* runAfterCommitHooks([hook])
    })

  return DbService.of({
    adapterDb: adapter.createAdapterDb({}),
    createAdapterDb: adapter.createAdapterDb,
    use,
    executeRows,
    withTransaction,
    withTenant,
    onAfterCommit,
  })
}

const registerDbHealthIfAvailable = (client: Base, name = 'postgres') =>
  Effect.gen(function* () {
    const maybeHealth = yield* Effect.serviceOption(HealthRegistry)
    if (Option.isSome(maybeHealth)) {
      yield* maybeHealth.value.registerScoped({
        name,
        timeoutMs: 2_000,
        check: Effect.asVoid(client.unsafe('SELECT 1')),
      })
    }
  })

interface TenantRlsLayerOptions {
  /** 显式启用多租户时列出全部租户表，启动时校验运行角色与每张表的 RLS。 */
  readonly tenantRlsTables?: readonly [string, ...string[]]
}

const validateTenantRls = Effect.fnUntraced(function* (client: Base, tables: readonly string[]) {
  if (tables.length === 0) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '多租户启动校验至少需要一张目标表',
    })
  }
  const [role] = yield* client.unsafe<{ rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user',
  )
  if (role?.rolsuper !== false || role.rolbypassrls !== false) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '多租户启动校验失败：运行角色必须为 NOSUPERUSER 且 NOBYPASSRLS',
    })
  }
  const inactive = yield* client.unsafe<{ name: string }>(
    `SELECT name FROM unnest($1::text[]) AS target(name)
     WHERE pg_catalog.row_security_active(pg_catalog.to_regclass(name)) IS NOT TRUE`,
    [tables],
  )
  if (inactive.length > 0) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: `多租户启动校验失败：以下目标表的 RLS 未生效：${inactive.map(({ name }) => name).join('、')}`,
    })
  }
})

// 只在共享连接池初始化时读取一次。HTTP 监听和 Worker 订阅均依赖此层。
const checkMigrations = Effect.fn('checkMigrations')(function* (client: Base) {
  const dir = yield* resolveMigrationsDir()
  const applied = yield* client
    .unsafe<{ name: string | null; hash: string }>(
      'SELECT name, hash FROM drizzle.__drizzle_migrations',
    )
    .pipe(
      Effect.mapError((error) => {
        const code = pgSqlState(error)
        if (code === '42501') {
          return new Error(
            '应用账号无权读取迁移记录，请核对迁移任务的 DATABASE_APP_ROLE 和只读授权。',
          )
        }
        if (code === '42P01' || code === '3F000') {
          return new Error('未找到迁移记录表，请核对目标库并先独立执行数据库迁移。')
        }
        return new Error(`无法读取迁移记录，请检查数据库连接与账本结构（${code ?? '未知错误'}）。`)
      }),
    )
  yield* Effect.try({
    try: () => assertMigrationHistory(readRequiredMigrations(dir), applied, 'ready'),
    catch: (cause) => (cause instanceof Error ? cause : new Error('读取数据库迁移文件失败')),
  })
})

interface PostgresLayerOptions extends TenantRlsLayerOptions {
  readonly healthName?: string
  readonly checkMigrations?: boolean
  readonly max?: number
  readonly idleTimeoutSeconds?: number
  readonly connectTimeoutSeconds?: number
}

interface PgliteLayerOptions extends TenantRlsLayerOptions {
  /** 测试态默认切换至非特权角色（例如 `app_user`），防止超级用户绕过 RLS 导致本地假绿 */
  readonly defaultLocalRole?: string
}

/**
 * 统一数据库服务：收口 `@effect/sql-pg`（生产）与 `@electric-sql/pglite@0.6.0`（本地测试），
 * 屏蔽驱动差异并内建 Fiber 事务隔离、子 `SAVEPOINT`、SQLSTATE 映射与 `onAfterCommit` 副作用边界。
 */
export class DbService extends Context.Service<DbService, DbServiceShape>()(
  '@verluma/api/DbService',
) {
  static layerPostgres(connectionString: string, options?: PostgresLayerOptions) {
    return Layer.effect(
      DbService,
      Effect.gen(function* () {
        const client = yield* PgClient.make({
          url: Redacted.make(connectionString),
          types: makePgTypes(),
          maxConnections: options?.max ?? 10,
          idleTimeout: `${options?.idleTimeoutSeconds ?? 20} seconds`,
          connectTimeout: `${options?.connectTimeoutSeconds ?? 10} seconds`,
          startupParameters: { statement_timeout: '30s' },
        })
        if (options?.checkMigrations) {
          yield* checkMigrations(client)
        }
        if (options?.tenantRlsTables !== undefined) {
          yield* validateTenantRls(client, options.tenantRlsTables)
        }
        const rootDb = yield* makeWithDefaults({ codecs: pgCodecs }).pipe(
          Effect.provideService(PgClient.PgClient, client),
        )
        const context = yield* Effect.context<never>()
        yield* registerDbHealthIfAvailable(client, options?.healthName)
        return {
          ...buildDbService({
            client,
            rootDb,
            createAdapterDb: (relations) => createPgAdapterDb(client, context, relations),
          }),
          poolStats: client.poolStats,
        }
      }),
    ).pipe(Layer.provide(Reactivity.layer))
  }

  static layerPglite(pg: PGlite, options?: PgliteLayerOptions) {
    return Layer.effect(
      DbService,
      Effect.gen(function* () {
        const { makePgliteBackend } = yield* Effect.promise(
          () => import('./pglite-effect-adapter.ts'),
        )
        const backend = yield* makePgliteBackend(pg)
        if (options?.tenantRlsTables !== undefined) {
          yield* validateTenantRls(backend.client, options.tenantRlsTables).pipe(Effect.orDie)
        }
        yield* registerDbHealthIfAvailable(backend.client)
        return buildDbService(backend, options)
      }),
    ).pipe(Layer.provide(Reactivity.layer))
  }
}
