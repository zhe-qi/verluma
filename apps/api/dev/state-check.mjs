// 仅使用本次 docker create 返回的容器 ID 和匿名卷。不读取开发库配置。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { createHistogram } from 'node:perf_hooks'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'

import { Clock, Context, Effect, Exit, Layer, Scope } from 'effect'
import postgres from 'postgres'

import { migratePostgres } from '@verluma/db/migrate'

import { DbService } from '../src/infra/db.layer.ts'
import { postgresStateLayer, stateOperation } from '../src/infra/postgres-state.ts'
import { RedisService } from '../src/infra/redis.layer.ts'
import { makeSessionStore } from '../src/infra/session-store.ts'
import { currentInstant } from '../src/shared/current-instant.ts'

const { values } = parseArgs({
  options: {
    seconds: { type: 'string' },
    concurrency: { type: 'string' },
    users: { type: 'string' },
  },
})
const seconds = Number(values.seconds ?? 5)
const concurrency = Number(values.concurrency ?? 16)
const users = Number(values.users ?? 100)
assert.ok(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 604800)
assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 256)
assert.ok(Number.isSafeInteger(users) && users > 0 && users <= 10000)
const image =
  'postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71'
const password = randomBytes(24).toString('hex')
const appPassword = randomBytes(24).toString('hex')
const aborted = new AbortController()
const stop = () => aborted.abort()
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
const output = (report) => process.stdout.write(JSON.stringify(report) + '\n')
const run = Effect.runPromise
const docker = async (...args) =>
  (
    await promisify(execFile)('docker', args, {
      env: { ...process.env, POSTGRES_PASSWORD: password },
      timeout: 180_000,
    })
  ).stdout.trim()

async function until(label, check, timeout = 60_000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    aborted.signal.throwIfAborted()
    // oxlint-disable-next-line no-await-in-loop -- 等待同一个服务下一次就绪
    if (await check()) {
      return
    }
    // oxlint-disable-next-line no-await-in-loop
    await delay(150)
  }
  throw new Error(`等待超时：${label}`)
}

async function state(url, scope) {
  const ctx = await run(
    Layer.buildWithScope(Layer.merge(postgresStateLayer(url), DbService.layerPostgres(url)), scope),
  )
  const service = Context.get(ctx, RedisService)
  assert.equal(service.rawClient, undefined)
  assert.equal((await run(service.infoOverview())).mode, 'postgres')
  return {
    service,
    sessions: makeSessionStore(Context.get(ctx, DbService), await run(Clock.Clock)),
    sql: service.postgres.sql,
  }
}

async function recover(container, scope, a, b) {
  const channel = randomUUID()
  const events = []
  let listens = 0
  await run(
    Scope.provide(
      a.service.subscribeScoped(
        channel,
        (value) => events.push(value),
        () => {
          listens++
        },
      ),
      scope,
    ),
  )
  await run(b.service.publish(channel, 'before'))
  await until('首条广播', () => events.length === 1)
  assert.deepEqual(events, ['before'])
  const userId = randomUUID()
  const session = {
    userId,
    id: randomUUID(),
    token: randomUUID(),
    expiresAt: (await run(currentInstant)).add({ hours: 1 }),
  }
  await a.sql`insert into "user" (id, name, username) values (${userId}, '恢复测试', ${userId})`
  await run(a.sessions.seedSession(session))
  assert.equal(await run(a.sessions.bindDevice(session.id, 'test')), true)
  assert.equal(await run(a.sessions.advanceDeviceRefreshSlot(session.id, 3)), true)
  const stale = await run(a.service.getPrincipalCache(userId))
  await run(a.service.set(stale.key, 'stale', 600))
  assert.equal(await run(a.service.bumpAuthzVersion()), 1)
  assert.equal(await run(b.service.bumpUserAuthzVersion(userId)), 1)
  const current = await run(a.service.getPrincipalCache(userId))
  assert.notEqual(current.key, stale.key)
  assert.equal(current.raw, null)
  const lease = randomUUID()
  const entered = Promise.withResolvers()
  let interrupted = false
  const holder = run(
    Effect.flip(
      b.service.withLock(
        lease,
        { ttlMs: 2500, renewIntervalMs: 250 },
        Effect.andThen(
          Effect.sync(() => entered.resolve()),
          Effect.never,
        ).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true
            }),
          ),
        ),
      ),
    ).pipe(Effect.timeout(45_000)),
  )
  await Promise.race([
    entered.promise,
    holder.then(() => {
      throw new Error('租约未成功取得')
    }),
  ])
  // 持久化一条未发送 NOTIFY 的事件，只有监听重连后的回查才能找回。
  await run(
    stateOperation(
      () => b.sql`insert into state_events(channel,message,expires_at)
    values (${channel},'missed',clock_timestamp()+interval '5 minutes')`,
    ),
  )
  await delay(200)
  assert.deepEqual(events, ['before'])
  const start = performance.now()
  let killed = false
  const failed = await run(
    Effect.flip(
      stateOperation(() =>
        a.sql.begin(async (tx) => {
          await tx`delete from "session" where id=${session.id}`
          await tx`update state_entries set value='9' where key='authz:ver'`
          await docker('kill', '--signal=KILL', container)
          killed = true
        }),
      ),
    ),
  )
  await until('收到 Docker 强制终止确认', () => killed)
  assert.equal(failed.code, 'INTERNAL_SERVER_ERROR')
  const lost = await holder
  assert.equal(lost.code, 'INTERNAL_SERVER_ERROR')
  assert.equal(interrupted, true)
  for (const effect of [
    a.service.ping,
    a.sessions.findSessionByToken(session.token),
    b.service.bumpAuthzVersion(),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- 分别检查停机时的拒绝语义
    const error = await run(Effect.flip(effect).pipe(Effect.timeout(15_000)))
    assert.equal(error.code, 'INTERNAL_SERVER_ERROR')
  }
  await docker('start', container)
  await until(
    '同一连接池重连',
    async () => (await run(Effect.exit(a.service.ping)))._tag === 'Success',
  )
  await until('LISTEN 重连和缺失事件回查', () => listens >= 2 && events.includes('missed'))
  await run(b.service.publish(channel, 'after'))
  await until('重启后新广播', () => events.includes('after'))
  assert.equal(await run(b.service.getAuthzVersion()), 1)
  assert.deepEqual(await run(b.service.getPrincipalCache(userId)), current)
  assert.equal((await run(b.sessions.findSessionByToken(session.token))).session.deviceBound, true)
  assert.equal((await run(a.sessions.getDeviceBinding(session.id))).refreshSlot, 3)
  assert.deepEqual(await run(a.sessions.revokeUserSessions(userId)), [session.id])
  assert.equal(await run(b.sessions.findSessionByToken(session.token)), null)
  assert.equal(
    await run(
      a.service.withLock(
        lease,
        { ttlMs: 2500, retryAttempts: 60, retryDelayMs: 100 },
        Effect.succeed('ok'),
      ),
    ),
    'ok',
  )
  assert.deepEqual(events, ['before', 'missed', 'after'])
  output({
    phase: 'recovery',
    killToVerifiedMs: Math.round(performance.now() - start),
    listens,
    events,
    interrupted,
  })
}

async function load(a, b) {
  const subjects = Array.from({ length: users }, () => randomUUID())
  const histogram = createHistogram()
  let errors = 0
  let firstError
  const startLsn = (await a.sql`select pg_current_wal_lsn() as lsn`)[0].lsn
  const start = performance.now()
  const report = (phase) => {
    const total = histogram.count + errors
    const duration = (performance.now() - start) / 1000
    const ms = (p) => Number((histogram.percentile(p) / 1e6).toFixed(3))
    output({
      phase,
      users,
      concurrency,
      seconds: Number(duration.toFixed(2)),
      total,
      errors,
      errorRate: errors / total,
      opsPerSecond: Math.round(total / duration),
      p50Ms: ms(50),
      p95Ms: ms(95),
      p99Ms: ms(99),
      maxMs: Number((histogram.max / 1e6).toFixed(3)),
    })
  }
  const timer = setInterval(() => report('progress'), 60_000)
  try {
    await Promise.all(
      Array.from({ length: concurrency }, async (_, i) => {
        const { service } = i % 2 ? a : b
        const ticket = `step-up:check:${i}`
        let n = i
        while (!aborted.signal.aborted && performance.now() < start + seconds * 1000) {
          const subject = subjects[(i + Math.floor(n / 5) * concurrency) % subjects.length]
          const operation = [
            () => service.getPrincipalCache(subject),
            () => service.bumpUserAuthzVersion(subject),
            () => service.incrWithExpire('cache:' + subject, 60),
            () => stateOperation(() => service.postgres.rateLimit(subject, 60_000, 'incr')),
            () =>
              service.set(ticket, subject, 60).pipe(
                Effect.andThen(service.getDel(ticket)),
                Effect.tap((value) => Effect.sync(() => assert.equal(value, subject))),
              ),
          ][n++ % 5]
          const before = performance.now()
          try {
            // oxlint-disable-next-line no-await-in-loop -- 每个并发客户端串行发送，直方图内存固定
            await run(operation())
            histogram.record(Math.max(1, Math.round((performance.now() - before) * 1e6)))
          } catch (cause) {
            errors++
            firstError ??= cause
          }
        }
      }),
    )
  } finally {
    clearInterval(timer)
  }
  aborted.signal.throwIfAborted()
  report('load')
  const [stats] =
    await a.sql`select pg_wal_lsn_diff(pg_current_wal_lsn(),${startLsn}::pg_lsn)::bigint as wal_bytes,
    (select count(*) from pg_stat_activity where application_name='verluma-state') as state_connections,
    (select sum(n_dead_tup) from pg_stat_user_tables where relname like 'state_%') as estimated_dead_tuples`
  output({ phase: 'postgres', ...stats })
  if (errors > 0) {
    throw firstError
  }
  assert.ok(histogram.count > 0)
}

// 引擎重启时 Docker 可能重新分配匿名端口，预留一个环回端口并显式绑定。
const reservation = createServer()
reservation.listen(0, '127.0.0.1')
await once(reservation, 'listening')
const port = reservation.address().port
await new Promise((done) => reservation.close(done))
const owner = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`
const url = `postgres://state_app:${appPassword}@127.0.0.1:${port}/postgres`
const scope = Scope.makeUnsafe('sequential')
const container = await docker(
  'create',
  '-p',
  `127.0.0.1:${port}:5432`,
  '-e',
  'POSTGRES_PASSWORD',
  image,
)
assert.match(container, /^[a-f0-9]{64}$/)
try {
  await docker('start', container)
  await until('PostgreSQL 18', () =>
    docker('exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres').then(
      () => true,
      () => false,
    ),
  )
  const sql = postgres(owner, { max: 1 })
  try {
    const [{ version }] = await sql`select current_setting('server_version') as version`
    assert.match(version, /^18\./)
    output({
      phase: 'start',
      image,
      version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    })
    await sql.unsafe(
      `CREATE ROLE state_app LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
    )
    await sql`alter default privileges in schema public grant select,insert,update,delete on tables to state_app`
  } finally {
    await sql.end()
  }
  await migratePostgres(owner, resolve(import.meta.dirname, '../../../libs/db/migrations'))
  const a = await state(url, scope)
  const b = await state(url, scope)
  await recover(container, scope, a, b)
  await load(a, b)
} finally {
  try {
    await run(Scope.close(scope, Exit.void))
  } finally {
    await docker('rm', '-f', '-v', container)
  }
}
