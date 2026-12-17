import assert from 'node:assert/strict'

import * as PgClient from '@effect/sql-pg/PgClient'
import { Console, Duration, Effect, Fiber, Redacted, Tracer } from 'effect'
import { Statement, type SqlError } from 'effect/sql'

export { sql } from 'drizzle-orm'

function percentile(values: number[], p: number) {
  assert(values.length > 0)
  return Number(values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1]!.toFixed(3))
}

const benchmark = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  // 同一半开区间内的登录尝试与成功次数。两个连接各自生成相同数据，无共享事务。
  for (const self of [false, true]) {
    const source = sql`from generate_series(0,10001) i where i >= ${1} and i < ${10001}
      and (${!self} or i % 5 = 0)`
    const attempts = sql<{ n: number }>`select count(*)::int as n ${source}`
    const successes = sql<{ n: number }>`select count(*)::int as n ${source} and i % 2 = 0`
    const single = sql<{ total: number; success: number }>`
      select count(*)::int as total, count(*) filter (where i % 2 = 0)::int as success ${source}`
    if (!self) {
      for (const statement of [attempts, successes, single]) {
        const plan = yield* sql<{
          'QUERY PLAN': string
        }>`explain (analyze, buffers, timing off) ${statement}`
        yield* Console.log(plan.map((line) => line['QUERY PLAN']).join('\n'))
      }
    }
    const pair = [attempts, successes] as const
    const workloads: Record<
      string,
      Effect.Effect<readonly (readonly { n: number }[])[], SqlError.SqlError>
    > = {
      concurrent: Effect.all(pair, { concurrency: 2 }),
      batch: sql.batch(pair),
      single: single.pipe(Effect.map(([row]) => [[{ n: row!.total }], [{ n: row!.success }]])),
    }
    const expected = [[{ n: self ? 2000 : 10000 }], [{ n: self ? 1000 : 5000 }]]
    for (const concurrency of [1, 4]) {
      for (const [mode, task] of Object.entries(workloads)) {
        const spans: Tracer.Span[] = []
        const tracer = Tracer.make({
          span: (options) => {
            const span = Tracer.nativeTracer.span(options)
            spans.push(span)
            return span
          },
        })
        const [first, value] = yield* Effect.timed(task)
        assert.deepEqual(value, expected)
        let used = 0
        let pending = 0
        const monitor = yield* Effect.forkChild(
          Effect.forever(
            Effect.gen(function* () {
              const stats = yield* sql.poolStats
              used = Math.max(used, stats.used)
              pending = Math.max(pending, stats.pending)
              yield* Effect.sleep(1)
            }),
          ),
        )
        const samples = yield* Effect.forEach(
          Array.from({ length: 40 }),
          () =>
            Effect.timed(task).pipe(
              Effect.map(([elapsed, result]) => {
                assert.deepEqual(result, expected)
                return Duration.toMillis(elapsed)
              }),
            ),
          { concurrency },
        ).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        )
        yield* Fiber.interrupt(monitor)
        const waits = spans
          .map((span) => span.attributes.get('db.client.connection.wait_time_ms'))
          .filter((value): value is number => typeof value === 'number')
        assert.equal(waits.length, samples.length * (mode === 'concurrent' ? 2 : 1))
        yield* Console.log(
          JSON.stringify({
            self,
            concurrency,
            mode,
            firstMs: Duration.toMillis(first),
            p50: percentile(samples, 0.5),
            p95: percentile(samples, 0.95),
            waitP95: percentile(waits, 0.95),
            used,
            pending,
          }),
        )
      }
    }
  }
  const failed = yield* Effect.result(sql.batch([sql`select 1`, sql`select 1/0`]))
  assert.equal(failed._tag, 'Failure')
  const slow = yield* Effect.forkChild(
    sql.batch([sql`select pg_sleep(8) /* phase3-slow */`, sql`select 1`]),
  )
  const active = sql`select pid from pg_stat_activity where datname = current_database()
    and pid <> pg_backend_pid() and state = 'active' and query like '%phase3-slow%'`
  yield* active.pipe(
    Effect.repeat({ until: (rows) => rows.length > 0 }),
    Effect.timeout('2 seconds'),
  )
  yield* Fiber.interrupt(slow).pipe(Effect.timeout('2 seconds'))
  yield* active.pipe(
    Effect.repeat({ until: (rows) => rows.length === 0 }),
    Effect.timeout('2 seconds'),
  )
  assert.deepEqual(yield* sql.batch([sql`select 1 as n`, sql`select 2 as n`]), [
    [{ n: 1 }],
    [{ n: 2 }],
  ])
  assert.equal((yield* sql.poolStats).used, 0)
  yield* Console.log('批失败、中断和连接归还通过')
})

export function compareBatch(url: string) {
  return benchmark.pipe(
    Effect.provide(
      PgClient.layer({
        url: Redacted.make(url),
        minConnections: 2,
        maxConnections: 2,
        acquireTimeout: '5 seconds',
        startupParameters: { statement_timeout: '10s' },
      }),
    ),
  )
}
