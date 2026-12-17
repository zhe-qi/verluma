import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { Effect, Tracer } from 'effect'

import { compareBatch, sql } from '../../../apps/api/dev/experiments/pg-batch.ts'
import { listAuditExecutionsRepo } from '../../../apps/api/src/features/ai/repo.ts'
import { listParamsCursorRepo } from '../../../apps/api/src/features/params/repo.ts'
import { DbService } from '../../../apps/api/src/infra/db.layer.ts'
import { whileWriterHoldsLock } from '../../../apps/api/src/testing/postgres-lock.ts'
import { runScript } from '../../effect-script.ts'

const target = URL.parse(process.env.VERLUMA_TEST_POSTGRES_URL ?? '')
assert(
  target &&
    ['postgres:', 'postgresql:'].includes(target.protocol) &&
    target.hostname === '127.0.0.1' &&
    target.pathname === '/vl_phase3_trials' &&
    !target.search &&
    !target.hash,
  '请在 VERLUMA_TEST_POSTGRES_URL 中显式指定本机独立的 vl_phase3_trials 空库',
)
const url = target.href

// 临时表无法跨连接加行锁。仅此表需要共享，清理只作用于本次成功创建的随机表。
const compareUpdate = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const table = sql`public.${sql.identifier('profile_' + randomUUID().replaceAll('-', ''))}`
  yield* Effect.acquireRelease(
    db.executeRows(sql`create unlogged table ${table} (
      id int primary key, name text, email text, verified boolean, deleted boolean, updated_at timestamptz)`),
    () => db.executeRows(sql`drop table ${table}`).pipe(Effect.orDie),
  )
  for (const mode of ['locked', 'oldNew', 'clearEmail', 'deleted'] as const) {
    const email = mode === 'clearEmail' ? 'probe@example.invalid' : null
    yield* db.executeRows(sql`truncate ${table}`)
    yield* db.executeRows(
      sql`insert into ${table} values (1, 'initial', ${email}, true, false, now())`,
    )
    const rows = yield* whileWriterHoldsLock(
      db.executeRows(sql`update ${table} set name = 'writer' where id = 1`),
      Effect.gen(function* () {
        if (mode === 'locked') {
          const before = yield* db.executeRows(sql`select name, email from ${table}
            where id = 1 and not deleted for update`)
          assert.deepEqual(before, [{ name: 'writer', email: null }])
        }
        // 用同一数据库时钟，statement_timestamp 对应等待前取时，排除主机间时钟偏差。
        return yield* db.executeRows(sql`update ${table} set name = 'waiter', email = null,
          verified = case when email is distinct from null then false else verified end,
          updated_at = statement_timestamp() where id = 1 and not deleted
          returning old.name as before, new.name as after, old.email, new.verified,
            new.updated_at < old.updated_at as regressed`)
      }),
      db.executeRows(
        sql`update ${table} set updated_at = clock_timestamp(), deleted = ${mode === 'deleted'} where id = 1`,
      ),
    )
    assert.deepEqual(
      rows,
      mode === 'deleted'
        ? []
        : [
            {
              before: 'writer',
              after: 'waiter',
              email,
              verified: email === null,
              regressed: mode !== 'locked',
            },
          ],
    )
    console.log(mode, rows)
  }
})

const compareCounts = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const mine = randomUUID()
  const other = randomUUID()
  yield* db.executeRows(
    sql`create temp table parents (id uuid primary key, user_id uuid, visible boolean) on commit drop`,
  )
  yield* db.executeRows(
    sql`insert into parents values (${mine}, ${mine}, true), (${other}, ${other}, true)`,
  )
  // 视图模拟独立的父记录可见性，保留子表的非空外键。
  yield* db.executeRows(
    sql`create temp view ai_conversations as select * from parents where visible`,
  )
  yield* db.executeRows(sql`create temp table ai_tool_executions (
    id uuid default uuidv7(), conversation_id uuid not null references parents, actor_id uuid,
    tool_name text, message_id uuid, tool_call_id text, department_id uuid, risk_tier text,
    required_permission text, args_json jsonb, approval_status text, approved_by uuid,
    approved_at timestamptz, expires_at timestamptz, execution_status text, result_summary jsonb,
    scope_snapshot jsonb, snapshot_json jsonb, proposal_json jsonb, error_code text,
    error_message text, duration_ms int, trace_id text, created_at timestamptz, updated_at timestamptz
  ) on commit drop`)
  yield* db.executeRows(sql`insert into ai_tool_executions (conversation_id,actor_id,tool_name)
    values (${mine},${mine},'own'), (${mine},${other},'foreign'), (${other},${mine},'hidden')`)
  const check = Effect.fnUntraced(function* (
    kind: 'ALL' | 'SELF',
    expected: string[],
    filter: { conversationId?: string; toolName?: string } = {},
  ) {
    for (const page of [1, 2]) {
      const spans: Tracer.Span[] = []
      const result = yield* listAuditExecutionsRepo(
        { page, pageSize: 20, sortBy: 'createdAt', sortOrder: 'asc', ...filter },
        kind === 'ALL' ? { kind } : { kind, ownerId: mine },
      ).pipe(
        Effect.withTracer(
          Tracer.make({
            span: (options) => {
              const span = Tracer.nativeTracer.span(options)
              spans.push(span)
              return span
            },
          }),
        ),
      )
      const queries = spans.filter((s) => s.attributes.has('db.query.text'))
      assert.equal(queries.length, page)
      assert.equal(result.total, expected.length)
      assert.deepEqual(result.rows.map((row) => row.toolName).sort(), page === 1 ? expected : [])
    }
  })
  yield* check('ALL', ['foreign', 'hidden', 'own'])
  yield* check('SELF', ['own'])
  yield* check('SELF', ['foreign', 'own'], { conversationId: mine })
  yield* check('SELF', [], { conversationId: mine, toolName: 'foreign' })
  yield* db.executeRows(sql`update parents set visible = false where id = ${other}`)
  yield* check('ALL', ['foreign', 'own'])
  yield* check('SELF', ['own'])
  yield* check('ALL', [], { toolName: 'hidden' })
  const candidate = yield* db.executeRows(
    sql`select count(*)::int as total from ai_tool_executions`,
  )
  assert.deepEqual(candidate, [{ total: 3 }])
  yield* db.executeRows(sql`drop view pg_temp.ai_conversations`)
  console.log('父表隐藏后 ALL / SELF / 去 JOIN', 2, 1, candidate)
})

const compareCursor = Effect.fnUntraced(function* () {
  const db = yield* DbService
  yield* db.executeRows(sql`create temp table params on commit drop as
    select md5(i::text)::uuid as id, lpad(i::text, 8, '0') as key, 'probe' || i as name,
    '1' as value, case when i % 2 = 0 then 'number' else 'string' end as value_type,
    timestamptz '2026-07-01 UTC' + ((i-1)/5) * interval '1 microsecond' as created_at,
    now() as updated_at, null::uuid as created_by, null::uuid as updated_by,
    null::text as description, false as is_public, false as is_readonly
    from generate_series(1,100000) i`)
  yield* db.executeRows(
    sql`alter table params alter column key set not null, alter column created_at set not null, add primary key(id)`,
  )
  yield* db.executeRows(sql`create unique index on params(key)`)
  yield* db.executeRows(sql`create index on params(created_at, id)`)
  yield* db.executeRows(sql`analyze params`)
  for (const sortBy of ['key', 'createdAt'] as const) {
    const col = sortBy === 'key' ? sql`key` : sql`created_at`
    for (const sortOrder of ['asc', 'desc'] as const) {
      const dir = sortOrder === 'asc' ? sql`asc` : sql`desc`
      const op = sortOrder === 'asc' ? sql`>` : sql`<`
      const order = sql`order by ${col} ${dir}, id ${dir}`
      for (const offset of [0, 1, 90001, 99999, 100000]) {
        const filtered = offset === 1
        const filter = filtered
          ? sql`value_type = 'string' and (key ilike '%probe1%' or name ilike '%probe1%')`
          : sql`true`
        const oracle = yield* db.executeRows<{ id: string; value: string }>(sql`
          select id, ${col} as value from params where ${filter} ${order}
          limit 22 offset ${Math.max(offset - 1, 0)}`)
        const point = offset ? oracle.shift() : undefined
        const cursor =
          point &&
          (sortBy === 'key'
            ? { sortBy, value: point.value, id: point.id }
            : { sortBy, value: Temporal.Instant.from(point.value), id: point.id })
        const rows = yield* listParamsCursorRepo(
          {
            sortBy,
            sortOrder,
            limit: 20,
            ...(filtered ? { keyword: 'probe1', valueType: 'string' as const } : {}),
          },
          cursor ?? null,
        )
        assert.deepEqual(
          rows.map((row) => row.id),
          oracle.slice(0, 21).map((row) => row.id),
        )
        if (!point || offset !== 90001) {
          continue
        }
        const v = sortBy === 'key' ? sql`${point.value}::text` : sql`${point.value}::timestamptz`
        const id = sql`${point.id}::uuid`
        for (const predicate of [
          sql`${col} ${op} ${v} or (${col} = ${v} and id ${op} ${id})`,
          sql`(${col}, id) ${op} (${v}, ${id})`,
        ]) {
          const query = sql`select * from params where ${predicate} ${order} limit 21`
          const result = yield* db.executeRows<{ id: string }>(query)
          assert.deepEqual(
            result.map((row) => row.id),
            rows.map((row) => row.id),
          )
          const plan = yield* db.executeRows<{ 'QUERY PLAN': string }>(sql`
            explain (analyze, buffers, timing off) ${query}`)
          console.log(sortBy, sortOrder, plan.map((line) => line['QUERY PLAN']).join('\n'))
        }
      }
    }
  }
})

const main = Effect.gen(function* () {
  const db = yield* DbService
  const metadata = yield* db.executeRows<{ version: string; db: string; empty: boolean }>(sql`
    select current_setting('server_version') as version, current_database() as db,
    not exists(select from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname !~ '^pg_' and n.nspname <> 'information_schema') as empty`)
  const info = metadata.at(0)
  assert(
    info && info.version.startsWith('18.') && info.db === 'vl_phase3_trials' && info.empty,
    '试验需要独立的 PostgreSQL 18 空库',
  )
  console.log(info.version)
  yield* Effect.scoped(compareUpdate())
  yield* db.withTransaction(compareCounts())
  yield* db.withTransaction(compareCursor())
}).pipe(Effect.provide(DbService.layerPostgres(url, { max: 2 })))

await runScript(main.pipe(Effect.andThen(compareBatch(url))))
