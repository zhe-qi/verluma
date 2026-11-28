import type { AnyRelations, Query } from 'drizzle-orm'
import { NoopLogger } from 'drizzle-orm/logger'
import {
  PgAsyncDatabase,
  PgAsyncPreparedQuery,
  PgAsyncSession,
  PgAsyncTransaction,
  PgDialect,
  type PgQueryResultHKT,
  type PgTransactionConfig,
  type PreparedQueryConfig,
} from 'drizzle-orm/pg-core'
import { type Context, Effect } from 'effect'
import type { Base } from 'effect/sql/SqlClient'

import { pgCodecs } from './pg-timestamp.ts'

class AdapterTransaction<R extends AnyRelations> extends PgAsyncTransaction<PgQueryResultHKT, R> {
  private readonly adapterSession: AdapterSession<R>
  constructor(dialect: PgDialect, session: AdapterSession<R>, relations: R) {
    super(dialect, session, relations, undefined, false)
    this.adapterSession = session
  }
  transaction<A>(body: (tx: PgAsyncTransaction<PgQueryResultHKT, R>) => Promise<A>) {
    return this.adapterSession.transaction(body)
  }
}

/** Better Auth 调用 Promise API，每个事务回调捕获驱动已绑定连接的上下文。 */
class AdapterSession<R extends AnyRelations> extends PgAsyncSession<PgQueryResultHKT, R> {
  private readonly client: Base
  private readonly relations: R
  private readonly context: Context.Context<never>
  constructor(dialect: PgDialect, client: Base, relations: R, context: Context.Context<never>) {
    super(dialect)
    this.client = client
    this.relations = relations
    this.context = context
  }

  prepareQuery<T extends PreparedQueryConfig>(
    query: Query,
    mode: 'arrays' | 'objects' | 'raw' | 'call',
    _name: string | boolean,
    mapper?: (rows: unknown[]) => unknown,
  ) {
    const execute = (params?: unknown[]) => {
      const statement = this.client.unsafe(query.sql, params)
      const result: Effect.Effect<unknown, unknown> =
        mode === 'arrays'
          ? statement.values
          : mode === 'raw'
            ? statement.raw
            : statement.withoutTransform
      return Effect.runPromiseWith(this.context)(result)
    }
    return new PgAsyncPreparedQuery<T>(execute, query, mapper, mode, new NoopLogger(), false)
  }

  transaction<A>(
    body: (tx: PgAsyncTransaction<PgQueryResultHKT, R>) => Promise<A>,
    config?: PgTransactionConfig,
  ): Promise<A> {
    const transaction = Effect.flatMap(Effect.context<never>(), (context) =>
      Effect.tryPromise({
        try: async () => {
          const session = new AdapterSession(this.dialect, this.client, this.relations, context)
          const tx = new AdapterTransaction(this.dialect, session, this.relations)
          if (config) {
            await tx.setTransaction(config)
          }
          return body(tx)
        },
        catch: (error) => error,
      }),
    )
    return Effect.runPromiseWith(this.context)(this.client.withTransaction(transaction))
  }
}

export function createPgAdapterDb<R extends AnyRelations>(
  client: Base,
  context: Context.Context<never>,
  relations: R,
) {
  const dialect = new PgDialect({ codecs: pgCodecs })
  return new PgAsyncDatabase<PgQueryResultHKT, R>(
    dialect,
    new AdapterSession(dialect, client, relations, context),
    relations,
  )
}
