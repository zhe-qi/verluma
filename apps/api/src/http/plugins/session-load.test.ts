import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { get, type ClientRequest } from 'node:http'
import process from 'node:process'
import { setInterval, setTimeout as delay } from 'node:timers/promises'

import { hashPassword } from 'better-auth/crypto'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import postgres from 'postgres'
import { it, vi } from 'vitest'

import { AuthService } from '#infra/auth.layer'
import { DbService, type DbServiceShape } from '#infra/db.layer'
import { postgresStateLayer } from '#infra/postgres-state'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { SseHubService } from '#shared/sse-hub'

import { ssePlugin } from './sse.plugin.ts'

// 本机手动运行。只接受已迁移、启用 pg_stat_statements 的独立空库，禁止使用日常开发库。
const provider = process.env.VERLUMA_SESSION_BENCH
const origin = 'http://localhost:3000'

function percentiles(samples: number[]) {
  samples.sort((a, b) => a - b)
  const ms = (q: number) => Number(samples[Math.ceil(q * samples.length) - 1]?.toFixed(2) ?? 0)
  return { p50: ms(0.5), p95: ms(0.95), p99: ms(0.99) }
}

function observer(sql: postgres.Sql, poolStats: NonNullable<DbServiceShape['poolStats']>) {
  // 仅排除本用例的观测查询和 SET，包含事务控制与共享状态 SQL。
  async function statements() {
    const [row] = await sql`SELECT coalesce(sum(calls), 0) AS n FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
      AND query NOT LIKE 'SET %' AND query NOT LIKE '%pg_stat_statements%'
      AND query NOT LIKE '%pg_stat_activity%'`
    return Number(row!.n)
  }

  return async (label: string, count: number, work: () => Promise<{ errors: number }>) => {
    const initial = await statements()
    let used = 0
    let pending = 0
    let locks = 0
    let stopped = false
    async function sample(period: number, read: () => Promise<void>) {
      for await (const _ of setInterval(period)) {
        if (stopped) {
          return
        }
        await read()
      }
    }
    const sampling = Promise.allSettled([
      sample(5, async () => {
        const stats = await Effect.runPromise(poolStats)
        used = Math.max(used, stats.used)
        pending = Math.max(pending, stats.pending)
      }),
      sample(60, async () => {
        const [row] = await sql`SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
        locks = Math.max(locks, Number(row!.n))
      }),
    ])
    const cpu = process.cpuUsage()
    const start = performance.now()
    try {
      const metrics = await work()
      const ms = performance.now() - start
      const usage = process.cpuUsage(cpu)
      const sqlCount = (await statements()) - initial
      const report = {
        provider,
        label,
        count,
        ms: Math.round(ms),
        rps: Math.round((1000 * count) / ms),
        ...metrics,
        sqlCount,
        used,
        pending,
        locks,
        cpuMs: Math.round((usage.user + usage.system) / 1000),
      }
      process.stdout.write(JSON.stringify(report) + '\n')
      assert.equal(metrics.errors, 0, label + ' 存在失败请求')
    } finally {
      stopped = true
      assert(
        (await sampling).every((s) => s.status === 'fulfilled'),
        '连接池或行锁采样失败',
      )
    }
  }
}

it.skipIf(!provider)(
  '本机真实会话负载及 SSE 首轮复核',
  { timeout: 240_000 },
  async ({ skip, signal }) => {
    const target = URL.parse(process.env.VERLUMA_TEST_POSTGRES_URL ?? '')
    const redis = URL.parse(process.env.VERLUMA_AUTH_TEST_REDIS_URL ?? '')
    if (provider !== 'redis' && provider !== 'postgres') {
      return skip('请选择 redis 或 postgres')
    }
    if (
      !target ||
      !['postgres:', 'postgresql:'].includes(target.protocol) ||
      target.hostname !== '127.0.0.1' ||
      target.pathname !== '/vl_session_bench' ||
      target.search ||
      target.hash
    ) {
      return skip('请指定本机独立的 vl_session_bench 空库')
    }
    if (
      provider === 'redis' &&
      (!redis ||
        redis.protocol !== 'redis:' ||
        redis.hostname !== '127.0.0.1' ||
        !/^\/[1-9]\d*$/.test(redis.pathname) ||
        redis.search ||
        redis.hash)
    ) {
      return skip('请指定本机独立的非零 Valkey 逻辑库')
    }

    await using cleanup = new AsyncDisposableStack()
    const sql = postgres(target.href, { max: 1 })
    cleanup.defer(() => sql.end())
    const [guard] = await sql`SELECT current_database() = 'vl_session_bench'
    AND pg_try_advisory_lock(hashtext('verluma:session-bench')) AS ready`
    if (!guard?.ready) {
      return skip('压测库不匹配或已被占用')
    }
    const tables = await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
    for (const { tablename } of tables) {
      // oxlint-disable-next-line no-await-in-loop -- 使用同一条观测连接逐表检查，遇到数据立即退出。
      const rows = await sql`SELECT 1 FROM ${sql(tablename)} LIMIT 1`
      if (rows.length) {
        return skip('压测库须为空，禁止运行种子脚本')
      }
    }
    const db = DbService.layerPostgres(target.href, { max: 10 })
    const runtime = ManagedRuntime.make(
      AuthService.layerLive({
        NODE_ENV: 'development',
        APP_PUBLIC_URL: origin,
        ADMIN_ORIGIN: origin,
        BETTER_AUTH_URL: origin,
        BETTER_AUTH_SECRET: randomBytes(36).toString('hex'),
      }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            db,
            provider === 'postgres'
              ? postgresStateLayer(target.href)
              : RedisService.layerLive(redis!.href),
            SessionStoreService.layerLive.pipe(Layer.provide(db)),
            SseHubService.layer({ subscribeBroadcast: false }),
          ),
        ),
      ),
    )
    cleanup.defer(() => runtime.dispose())
    const context = await runtime.context()
    const state = Context.get(context, RedisService)
    if (provider === 'redis' && (await state.rawClient?.dbsize()) !== 0) {
      return skip('Valkey 逻辑库须为空')
    }
    const auth = Context.get(context, AuthService)
    const store = Context.get(context, SessionStoreService)
    const hub = Context.get(context, SseHubService)
    const measure = observer(sql, Context.get(context, DbService).poolStats!)
    const prefix = 'bench' + randomBytes(4).toString('hex')
    const users = Array.from({ length: 400 }, (_, i) => ({
      id: randomUUID(),
      username: prefix + i,
      name: '压测',
      email: prefix + i + '@example.test',
    }))
    const ids = users.map((user) => user.id)
    const password = randomUUID()
    const hash = await hashPassword(password)
    await sql`INSERT INTO "user" ${sql(users)}`
    cleanup.defer(async () => {
      await sql.begin((tx) => [
        tx`DELETE FROM login_logs WHERE user_id IN ${tx(ids)}`,
        tx`DELETE FROM "user" WHERE id IN ${tx(ids)}`,
      ])
    })
    cleanup.defer(async () => {
      await runtime.runPromise(
        state.del(
          ...ids.flatMap((id) => [`auth:login:lock:uid:${id}`, `auth:login:fail:uid:${id}`]),
        ),
      )
    })
    await sql`INSERT INTO account ${sql(
      ids.map((id) => ({
        account_id: id,
        user_id: id,
        provider_id: 'credential',
        password: hash,
      })),
    )}`
    const subjects = users.map(({ id, username }) => ({
      id,
      username,
      cookie: '',
      headers: new Headers(),
      bearer: new Headers(),
      sid: '',
    }))

    function requests(
      label: string,
      count: number,
      action: (user: (typeof subjects)[number]) => Promise<void>,
    ) {
      return measure(label, count, async () => {
        const times: number[] = []
        let cursor = 0
        let errors = 0
        await Promise.all(
          Array.from({ length: 8 }, async () => {
            while (cursor < count && !signal.aborted) {
              const subject = subjects[cursor++ % subjects.length]!
              const start = performance.now()
              try {
                // oxlint-disable-next-line no-await-in-loop -- 固定八条并发请求链。
                await action(subject)
              } catch {
                errors++
              }
              times.push(performance.now() - start)
            }
          }),
        )
        signal.throwIfAborted()
        return { latency: percentiles(times), errors }
      })
    }

    await requests('login', users.length, async (user) => {
      const response = await auth.handler(
        new Request(origin + '/api/auth/sign-in/username', {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify({ username: user.username, password }),
        }),
        context,
      )
      const cookie = response.headers
        .getSetCookie()
        .find((k) => k.includes('session_token='))
        ?.split(';')[0]
      const bearer = response.headers.get('set-auth-token')
      assert(response.status === 200 && cookie && bearer)
      user.cookie = cookie
      user.headers.set('cookie', cookie)
      user.bearer.set('authorization', 'Bearer ' + bearer)
    })
    for (const user of subjects) {
      // oxlint-disable-next-line no-await-in-loop -- 串行预热，记录续期前的会话 ID。
      const session = await runtime.runPromise(auth.getSession(user.headers))
      assert(session?.userId === user.id, '登录后会话归属不匹配')
      user.sid = session.sessionId
    }
    await requests('cookie', users.length * 5, async (user) => {
      assert.equal(
        (await runtime.runPromise(auth.getSession(user.headers, () => {})))?.userId,
        user.id,
      )
    })
    await requests('bearer', users.length * 5, async (user) => {
      assert.equal(
        (await runtime.runPromise(auth.getSessionBearerOnly(user.bearer)))?.userId,
        user.id,
      )
    })
    await sql`UPDATE session SET expires_at = now() + interval '1 minute' WHERE user_id IN ${sql(ids)}`
    await requests('renew', users.length, async (user) => {
      const renewed: string[] = []
      const session = await runtime.runPromise(
        auth.getSession(user.headers, (cookies) => renewed.push(...cookies)),
      )
      assert(renewed.length > 0 && session?.sessionId === user.sid)
    })

    const app = Fastify()
    cleanup.defer(() => app.close())
    const times: number[] = []
    const buckets = new Map<number, number>()
    await app.register(ssePlugin, {
      effectRuntime: runtime,
      auth: {
        ...auth,
        getSession: (headers) =>
          Effect.gen(function* () {
            const start = performance.now()
            const result = yield* auth.getSession(headers)
            if (result) {
              times.push(performance.now() - start)
              const second = Math.floor(start / 1000)
              buckets.set(second, (buckets.get(second) ?? 0) + 1)
            }
            return result
          }),
      },
    })
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    async function streams(count: number) {
      const clients: ClientRequest[] = []
      try {
        await requests(
          'connect' + count,
          count,
          (user) =>
            new Promise<void>((resolve, reject) => {
              const req = get(
                address + '/api/events/stream',
                {
                  headers: { accept: 'text/event-stream', cookie: user.cookie },
                  agent: false,
                },
                (res) => {
                  if (res.statusCode !== 200) {
                    return reject(new Error('订阅失败'))
                  }
                  res.once('data', () => {
                    req.setTimeout(0)
                    resolve()
                  })
                  res.resume()
                },
              )
              req.setTimeout(15_000, () => req.destroy(new Error('订阅超时')))
              req.on('error', reject)
              clients.push(req)
            }),
        )
        // 排除建连握手和首次主体检查，保留插件真实的 30 秒复核间隔。
        times.length = 0
        buckets.clear()
        await measure('sse' + count, count, async () => {
          const deadline = performance.now() + 45_000
          while (times.length < count && performance.now() < deadline && !signal.aborted) {
            // oxlint-disable-next-line no-await-in-loop
            await delay(25)
          }
          await delay(100)
          const connected = hub.getStats().totalConnections
          return {
            verified: times.length,
            connected,
            peakRps: Math.max(0, ...buckets.values()),
            authLatency: percentiles(times),
            errors: Math.max(Math.abs(count - times.length), Math.abs(count - connected)),
          }
        })
      } finally {
        for (const req of clients) {
          req.destroy()
        }
        await vi.waitFor(() => assert.equal(hub.getStats().totalConnections, 0), { timeout: 5000 })
      }
    }
    await streams(500)
    await streams(2000)
    await requests('revoke', users.length, async (user) => {
      assert(await runtime.runPromise(store.revokeSessionById(user.sid, user.id)))
    })
    await requests('recheck', users.length, async (user) => {
      assert.equal(await runtime.runPromise(auth.getSession(user.headers)), null)
    })
  },
)
