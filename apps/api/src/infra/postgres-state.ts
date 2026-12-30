import { randomUUID } from 'node:crypto'

import { Effect, Layer, Option } from 'effect'
import postgres, { type Sql, type TransactionSql } from 'postgres'

import { appError } from '#shared/errors'
import { HealthRegistry } from '@verluma/runtime'

import { assertOutsideTransaction } from './db.layer.ts'
import {
  makeCommonRedisHelpers,
  MAX_PURGE_KEYS,
  RedisService,
  type RedisServiceShape,
  buildPrincipalCacheKey,
  principalCacheKeyPrefix,
} from './redis.layer.ts'

// 原始驱动异常可能携带参数（挑战等）。只向上层传递安全诊断。
export function stateOperation<A>(run: () => PromiseLike<A>) {
  return Effect.andThen(
    assertOutsideTransaction('共享状态'),
    Effect.tryPromise({
      try: run,
      catch: () =>
        appError('INTERNAL_SERVER_ERROR', undefined, { why: 'PostgreSQL 共享状态不可用' }),
    }),
  )
}

const expiryTables = ['state_entries', 'state_events', 'state_leases', 'state_usage'] as const
export const cleanExpiredState = (sql: Sql) =>
  Effect.forEach(expiryTables, (table) =>
    stateOperation(async () => {
      const rows = await sql`delete from ${sql(table)} where ctid in (select ctid from ${sql(table)}
    where expires_at <= statement_timestamp() order by expires_at limit 500 for update skip locked)`
      return rows.count
    }),
  )

function makeState(sql: Sql) {
  const read = async (key: string, consume = false) => {
    const [row] = consume
      ? await sql`delete from state_entries where key=${key} and (expires_at is null or expires_at>clock_timestamp()) returning value`
      : await sql`select value from state_entries where key=${key} and (expires_at is null or expires_at>clock_timestamp())`
    return row ? String(row.value) : null
  }
  const remove = async (...keys: readonly string[]) =>
    keys.length === 0 ? 0 : (await sql`delete from state_entries where key in ${sql(keys)}`).count
  const write = async (key: string, value: string, ttl?: number, absolute?: number) => {
    const expiry =
      absolute !== undefined
        ? sql`to_timestamp(${absolute}::double precision/1000)`
        : ttl === undefined
          ? null
          : sql`clock_timestamp()+${ttl} * interval '1 second'`
    await sql`insert into state_entries (key,value,expires_at) values (${key},${value},${expiry})
      on conflict(key) do update set value=excluded.value,expires_at=excluded.expires_at`
  }
  const increment = async (db: Sql | TransactionSql, key: string, ttl?: number) => {
    const [row] =
      await db`insert into state_entries as s(key,value,expires_at) values (${key},'1',${ttl === undefined ? null : db`clock_timestamp()+${ttl} * interval '1 second'`})
    on conflict(key) do update set value=case when s.expires_at<=clock_timestamp() then '1' else (s.value::bigint+1)::text end,
    expires_at=case when s.expires_at<=clock_timestamp() then excluded.expires_at else coalesce(excluded.expires_at,s.expires_at) end returning value`
    return Number(row!.value)
  }
  return {
    sql,
    read,
    write,
    remove,
    increment,
    captcha: {
      get: (key: string) => read(key),
      getDel: (key: string) => read(key, true),
      set: (key: string, value: string, expiresAtMs: number) =>
        write(key, value, undefined, expiresAtMs),
      del: async (key: string) => {
        await remove(key)
      },
    },
    loginFailure: (failKey: string, lockKey: string, ttl: number, max: number) =>
      stateOperation(() =>
        sql.begin(async (tx) => {
          const count = await increment(tx, failKey, ttl)
          if (count >= max) {
            await tx`insert into state_entries(key,value,expires_at) values (${lockKey},${String(count)},clock_timestamp()+${ttl} * interval '1 second')
          on conflict(key) do update set value=excluded.value,expires_at=excluded.expires_at`
          }
          return count
        }),
      ),
    rateLimit: async (key: string, windowMs: number, action: 'incr' | 'read' | 'decr') => {
      const id = 'http:' + key
      const fields = sql`value::int as current, greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())*1000))::int as ttl`
      const [row] =
        action === 'incr'
          ? await sql`insert into state_entries as s(key,value,expires_at) values (${id},'1',clock_timestamp()+${windowMs} * interval '1 millisecond')
        on conflict(key) do update set value=case when s.expires_at<=clock_timestamp() then '1' else (s.value::int+1)::text end,
        expires_at=case when s.expires_at<=clock_timestamp() or s.value='0' then excluded.expires_at else s.expires_at end returning ${fields}`
          : action === 'read'
            ? await sql`select ${fields} from state_entries where key=${id} and expires_at>clock_timestamp()`
            : await sql`update state_entries set value=greatest(0,value::int-1)::text where key=${id} and expires_at>clock_timestamp() returning ${fields}`
      return { current: Number(row?.current ?? 0), ttl: Number(row?.ttl ?? 0) }
    },
  }
}
export type PostgresState = ReturnType<typeof makeState>

function lease(sql: Sql): RedisServiceShape['withLock'] {
  return (resource, options, work) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const owner = randomUUID()
        const ttl = options.ttlMs
        const conflict = () => appError('CONFLICT', { resource: '分布式锁' })
        const interval = Math.max(1, Math.min(options.renewIntervalMs ?? ttl / 3, ttl / 2))
        const lost = () =>
          appError('INTERNAL_SERVER_ERROR', undefined, { why: '共享租约超时或续期失败' })
        let deadline = 0
        for (let attempt = 0; ; attempt++) {
          const started = performance.now()
          const rows = yield* stateOperation(
            () => sql`insert into state_leases as l(resource,owner,expires_at)
       values (${resource},${owner},clock_timestamp()+${ttl} * interval '1 millisecond')
       on conflict(resource) do update set owner=excluded.owner,expires_at=clock_timestamp()+${ttl} * interval '1 millisecond'
       where l.expires_at<=clock_timestamp() returning owner`,
          )
          if (rows.length) {
            deadline = started + ttl
            break
          }
          if (attempt >= (options.retryAttempts ?? 0)) {
            return yield* conflict()
          }
          yield* restore(Effect.sleep(options.retryDelayMs ?? 50))
        }
        const renew = Effect.gen(function* () {
          for (;;) {
            yield* Effect.sleep(
              Math.max(1, Math.min(interval, deadline - performance.now() - interval / 2)),
            )
            const started = performance.now()
            if (started >= deadline) {
              return yield* lost()
            }
            const rows = yield* stateOperation(
              () => sql`update state_leases set expires_at=clock_timestamp()+${ttl} * interval '1 millisecond'
         where resource=${resource} and owner=${owner} and expires_at>clock_timestamp() returning owner`,
            ).pipe(
              Effect.timeoutOrElse({
                duration: deadline - started,
                orElse: () => Effect.fail(lost()),
              }),
            )
            if (!rows.length) {
              return yield* conflict()
            }
            deadline = started + ttl
          }
        })
        const bounded =
          options.maxHoldMs === undefined
            ? work
            : work.pipe(
                Effect.timeoutOrElse({
                  duration: options.maxHoldMs,
                  orElse: () => Effect.fail(lost()),
                }),
              )
        return yield* restore(
          Effect.suspend(() =>
            performance.now() >= deadline ? Effect.fail(lost()) : Effect.raceFirst(bounded, renew),
          ),
        ).pipe(
          Effect.ensuring(
            stateOperation(
              () => sql`delete from state_leases where resource=${resource} and owner=${owner}`,
            ).pipe(Effect.catch(() => Effect.logWarning('释放共享租约失败，等待到期'))),
          ),
        )
      }),
    )
}

function broadcasts(sql: Sql): Pick<RedisServiceShape, 'publish' | 'subscribeScoped'> {
  return {
    publish: (channel, message) =>
      stateOperation(async () => {
        await sql`with e as (insert into state_events(channel,message,expires_at) values (${channel},${message},clock_timestamp()+interval '5 minutes') returning id)
    select pg_notify('verluma_state',id::text) from e`
        return 1
      }),
    subscribeScoped: (channel, onMessage, onSubscribed) =>
      Effect.gen(function* () {
        // 先监听再回查。通知仅唤醒读取，断连后重查保留窗口，已读事件按编号去重。
        const [start] = yield* stateOperation(
          () => sql`select (clock_timestamp()+interval '5 minutes')::text as cutoff`,
        )
        const seen = new Map<string, number>()
        const pending = new Set<string>()
        let resync = true
        let stopped = false
        let nextPrune = 0
        const drain = stateOperation(async () => {
          const full = resync
          resync = false
          const ids = Array.from(pending)
          pending.clear()
          if (!full && !ids.length) {
            return
          }
          const rows =
            await sql`select id,message,extract(epoch from expires_at-clock_timestamp())::int as ttl from state_events
      where channel=${channel} and expires_at>=${String(start!.cutoff)}::timestamptz and expires_at>statement_timestamp() ${full ? sql`` : sql`and id in ${sql(ids)}`} order by id`
          if (stopped) {
            return
          }
          const now = performance.now()
          if (nextPrune <= now) {
            nextPrune = now + 10000
            for (const [id, end] of seen) {
              if (end < now) {
                seen.delete(id)
              }
            }
          }
          for (const row of rows) {
            const id = String(row.id)
            if (!seen.has(id)) {
              seen.set(id, now + (Number(row.ttl) + 2) * 1000)
              onMessage(String(row.message))
            }
          }
        })
        yield* Effect.acquireRelease(
          stateOperation(() =>
            sql.listen(
              'verluma_state',
              (id) => {
                if (/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) {
                  if (pending.size >= 500) {
                    resync = true
                    pending.clear()
                  }
                  pending.add(id)
                }
              },
              () => {
                resync = true
                onSubscribed?.()
              },
            ),
          ),
          (sub) =>
            Effect.gen(function* () {
              stopped = true
              yield* Effect.tryPromise(() => sub.unlisten()).pipe(
                Effect.timeoutOption(1500),
                Effect.catch(() => Effect.logWarning('状态订阅已断开')),
              )
            }),
        )
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              if (resync || pending.size) {
                yield* drain.pipe(
                  Effect.catch(() =>
                    Effect.gen(function* () {
                      resync = true
                      yield* Effect.sleep(1000)
                    }),
                  ),
                )
              }
              yield* Effect.sleep(30)
            }),
          ),
        )
      }),
  }
}

export function postgresStateLayer(url: string) {
  return Layer.effect(
    RedisService,
    Effect.gen(function* () {
      // 独立的短事务池避免认证回调与业务事务互等，listen 由驱动另开一条专用连接。
      const sql = yield* Effect.acquireRelease(
        Effect.sync(() =>
          postgres(url, {
            max: 4,
            connect_timeout: 4,
            idle_timeout: 30,
            connection: {
              application_name: 'verluma-state',
              statement_timeout: 5000,
              lock_timeout: 2000,
            },
          }),
        ),
        (db) => Effect.promise(() => db.end({ timeout: 2 })),
      )
      const state = makeState(sql)
      const ping = stateOperation(async () => {
        await sql`select 1 from state_entries,state_leases,state_events,state_usage limit 0`
        return 'PONG'
      })
      yield* ping.pipe(
        Effect.mapError(
          () => new Error('PostgreSQL 共享状态不可用，请检查数据库版本、迁移和运行账号'),
        ),
      )
      const registry = yield* Effect.serviceOption(HealthRegistry)
      if (Option.isSome(registry)) {
        yield* registry.value.registerScoped({
          name: 'postgres-state',
          timeoutMs: 2000,
          check: ping.pipe(Effect.asVoid),
        })
      }
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.andThen(
            Effect.sleep('10 seconds'),
            cleanExpiredState(sql).pipe(
              Effect.catch(() => Effect.logWarning('过期状态清理失败，稍后重试')),
            ),
          ),
        ),
      )
      const service = makeCommonRedisHelpers({
        ping,
        get: (key) => stateOperation(() => state.read(key)),
        getDel: (key) => stateOperation(() => state.read(key, true)),
        set: (key, value, ttl) => stateOperation(() => state.write(key, value, ttl)),
        fillCache: (key, expected, value, ttl) =>
          stateOperation(async () => {
            const expiry = sql`clock_timestamp()+${ttl} * interval '1 second'`
            const rows =
              expected === null
                ? await sql`insert into state_entries as s (key,value,expires_at)
                  values (${key},${value},${expiry})
                  on conflict(key) do update set value=excluded.value,expires_at=excluded.expires_at
                  where s.expires_at<=clock_timestamp()`
                : await sql`update state_entries set value=${value},expires_at=${expiry}
                  where key=${key} and value=${expected}
                  and (expires_at is null or expires_at>clock_timestamp())`
            return rows.count === 1
          }),
        del: (...keys) => stateOperation(() => state.remove(...keys)),
        incr: (key) => stateOperation(() => state.increment(sql, key)),
        incrWithExpire: (key, ttl) => stateOperation(() => state.increment(sql, key, ttl)),
        mget: (...keys) =>
          stateOperation(async () => {
            if (!keys.length) {
              return []
            }
            const rows =
              await sql`select key,value from state_entries where key in ${sql(keys)} and (expires_at is null or expires_at>statement_timestamp())`
            const values = new Map(rows.map((r) => [String(r.key), String(r.value)]))
            return keys.map((k) => values.get(k) ?? null)
          }),
        getPrincipalCache: (user, scope) =>
          stateOperation(async () => {
            const suffix = scope === undefined ? '' : ':' + scope
            const prefix = principalCacheKeyPrefix(scope)
            const [row] =
              await sql`with versions as (select coalesce((select value::bigint from state_entries where key=${'authz:ver' + suffix}),0) as g,
       coalesce((select value::bigint from state_entries where key=${'authz:uver' + suffix + ':' + user}),0) as u)
       select g,u,value from versions left join state_entries on key=${prefix}||g||':u'||u||':'||${user} and (expires_at is null or expires_at>statement_timestamp())`
            return {
              key: buildPrincipalCacheKey(Number(row!.g), user, Number(row!.u), scope),
              raw: row!.value === null ? null : String(row!.value),
            }
          }),
        withLock: lease(sql),
        ...broadcasts(sql),
        infoOverview: () =>
          stateOperation(async () => {
            const [row] =
              await sql`select count(*) filter(where (starts_with(key,'cache:') or starts_with(key,'authz:principal:')) and (expires_at is null or expires_at>statement_timestamp())) as total,
       count(*) filter(where expires_at<=statement_timestamp()) as expired from state_entries`
            return {
              mode: 'postgres' as const,
              connected: true,
              redisVersion: null,
              usedMemoryBytes: null,
              usedMemoryHuman: null,
              totalKeys: Number(row!.total),
              expiredCount: Number(row!.expired),
              keyspaceHits: null,
              keyspaceMisses: null,
            }
          }),
        scanKeys: ({ prefix, cursor, limit, keyword }) =>
          stateOperation(async () => {
            const offset = Math.min(10000000, Math.max(0, Number.parseInt(cursor ?? '0', 10) || 0))
            const size = Math.max(1, Math.min(100, limit ?? 30))
            const rows =
              await sql`select key,coalesce(floor(extract(epoch from expires_at-statement_timestamp()))::int,-1) as ttl, octet_length(value) as bytes from state_entries
       where (starts_with(key,'cache:') or starts_with(key,'authz:principal:')) and starts_with(key,${prefix})
       and (expires_at is null or expires_at>statement_timestamp()) and strpos(lower(key),lower(${keyword ?? ''}))>0
       order by key limit ${size + 1} offset ${offset}`
            const hasMore = rows.length > size
            return {
              items: rows.slice(0, size).map((r) => ({
                key: String(r.key),
                ttlSeconds: Number(r.ttl),
                sizeBytes: Number(r.bytes),
                type: 'string',
              })),
              nextCursor: hasMore ? String(offset + size) : null,
              hasMore,
              scannedCount: rows.length,
            }
          }),
        unlinkByPrefix: (prefix, maxKeys) =>
          stateOperation(async () => {
            if (!prefix.startsWith('cache:')) {
              throw new Error('仅允许清理业务缓存')
            }
            const size = Math.max(1, Math.min(MAX_PURGE_KEYS, maxKeys ?? 1000))
            const [row] =
              await sql`with targets as (select key from state_entries where starts_with(key,${prefix}) order by key limit ${size + 1}),
       removed as (delete from state_entries where key in (select key from targets order by key limit ${size}) returning key)
       select (select count(*) from removed) as n,(select count(*) from targets)>${size} as more`
            return { deletedCount: Number(row!.n), truncated: Boolean(row!.more) }
          }),
      })
      return RedisService.of({ ...service, postgres: state })
    }),
  )
}
