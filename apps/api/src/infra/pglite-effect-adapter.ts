import { makeCompiler } from '@effect/sql-pg/PgClient'
import type { Result as PgResult } from '@effect/sql-pg/PgConnection'
import type { PGlite } from '@electric-sql/pglite'
import type { AnyRelations, EmptyRelations, Query } from 'drizzle-orm'
import {
  EffectPgDatabase,
  EffectPgTransaction,
  type EffectPgQueryEffectHKT,
  type EffectPgQueryResultHKT,
} from 'drizzle-orm/effect-postgres'
import { PgDialect, type PgTransactionConfig, type PreparedQueryConfig } from 'drizzle-orm/pg-core'
import { PgEffectPreparedQuery, PgEffectSession } from 'drizzle-orm/pg-core/effect'
import { drizzle, pgliteCodecs, pgliteRawTextParsers } from 'drizzle-orm/pglite'
import { Effect, Semaphore, Stream } from 'effect'
import * as SqlClient from 'effect/sql/SqlClient'
import type { Connection } from 'effect/sql/SqlConnection'
import { SqlError, UnknownError } from 'effect/sql/SqlError'

import { appError } from '#shared/errors'

type Tx = EffectPgTransaction<EffectPgQueryResultHKT, EmptyRelations>

class PgliteEffectSession extends PgEffectSession<EffectPgQueryEffectHKT, EffectPgQueryResultHKT> {
  private readonly client: SqlClient.SqlClient
  constructor(dialect: PgDialect, client: SqlClient.SqlClient) {
    super(dialect)
    this.client = client
  }
  prepareQuery<T extends PreparedQueryConfig>(
    query: Query,
    mode: 'arrays' | 'objects' | 'raw' | 'call',
    _name: string | boolean,
    mapper?: (rows: unknown[]) => unknown,
  ) {
    const execute = (params?: unknown[]) => {
      const statement = this.client.unsafe(query.sql, params)
      if (mode === 'arrays') {
        return statement.values
      }
      if (mode === 'raw') {
        return statement.raw
      }
      return statement.withoutTransform
    }
    return new PgEffectPreparedQuery<T, EffectPgQueryEffectHKT>(
      execute,
      query,
      mapper,
      mode,
      { logQuery: () => Effect.void },
      false,
    )
  }
  transaction<A, E, R>(
    body: (tx: Tx) => Effect.Effect<A, E, R>,
    config?: PgTransactionConfig,
  ): Effect.Effect<A, E | SqlError, R> {
    const tx: Tx = new EffectPgTransaction(this.dialect, this, {})
    const settings = config
      ? Effect.mapError(
          tx.setTransaction(config),
          (cause) => new SqlError({ reason: new UnknownError({ cause }) }),
        )
      : Effect.void
    return this.client.withTransaction(Effect.andThen(settings, () => body(tx)))
  }
}

/** 单个 WASM 连接在事务全程独占，普通查询也通过同一信号量借用连接。 */
export const makePgliteBackend = Effect.fnUntraced(function* (pg: PGlite) {
  const gate = yield* Semaphore.make(1)
  const run = <A>(query: () => Promise<A>) =>
    Effect.tryPromise({
      try: query,
      catch: (cause) =>
        new SqlError({
          reason: new UnknownError({
            cause,
            message: 'PGlite 查询失败',
          }),
        }),
    })
  const raw = (sql: string, params: readonly unknown[]) =>
    run(() => pg.query<Record<string, unknown>>(sql, [...params]))
  const rows: Connection['execute'] = (sql, params, transform) =>
    raw(sql, params).pipe(
      Effect.map((result) => (transform ? transform(result.rows) : result.rows)),
    )
  const values: Connection['executeValues'] = (sql, params) =>
    run(() =>
      pg.query<unknown[]>(sql, [...params], { rowMode: 'array', parsers: pgliteRawTextParsers }),
    ).pipe(Effect.map((result) => result.rows))
  const connection: Connection = {
    execute: rows,
    executeRaw: (sql, params) =>
      Effect.map(raw(sql, params), (result): PgResult => ({
        rows: result.rows,
        command: result.command ?? '',
        rowCount: result.rowCount ?? result.rows.length,
        oid: null,
        fields: result.fields.map((field) => ({ name: field.name, dataTypeId: field.dataTypeID })),
      })),
    executeValues: values,
    executeValuesUnprepared: values,
    executeUnprepared: (sql, params, transform) =>
      params.length
        ? rows(sql, params, transform)
        : run(() => pg.exec(sql)).pipe(
            Effect.map((result) => result.flatMap((batch) => batch.rows)),
          ),
    executeStream: (sql, params, transform) =>
      Stream.unwrap(Effect.map(rows(sql, params, transform), Stream.fromIterable)),
  }
  const client = yield* SqlClient.make({
    driver: 'pglite',
    acquirer: Effect.as(gate.takeScoped(1), connection),
    compiler: makeCompiler(),
    spanAttributes: [],
    // PostgreSQL 会将已中止事务的 COMMIT 转为 ROLLBACK，必须按实际标签决定是否触发钩子。
    commit: () =>
      run(async () => {
        const results = await pg.exec('COMMIT')
        const command = results.at(-1)?.command
        if (command !== 'COMMIT') {
          throw appError('INTERNAL_SERVER_ERROR', undefined, {
            why:
              command === 'ROLLBACK'
                ? '顶层事务提交失败，数据库返回命令标签 ROLLBACK'
                : '顶层事务提交失败，数据库未返回 COMMIT 标签',
          })
        }
      }),
    // 忽略原因：回滚失败时保留原始提交错误。
    onCommitFailure: (conn) => Effect.ignore(conn.executeUnprepared('ROLLBACK', [], undefined)),
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
  })
  const dialect = new PgDialect({ codecs: pgliteCodecs })
  return {
    client,
    rootDb: new EffectPgDatabase(dialect, new PgliteEffectSession(dialect, client), {}),
    createAdapterDb: <TRelations extends AnyRelations>(relations: TRelations) =>
      drizzle({ client: pg, relations }),
  }
})
