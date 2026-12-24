// 仅对本次创建的两个容器执行迁移、错误注入和恢复，不读取开发连接。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

import { Redis } from 'ioredis'
import postgres from 'postgres'

import { migratePostgres } from '@verluma/db/migrate'

const execute = promisify(execFile)
const created = []
const password = randomBytes(24).toString('hex')
const pg =
  'postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71'
const valkey =
  'valkey/valkey:8.1-alpine@sha256:c3b7a10e8080c9de0c61791a78c791b293fa440e791d7b67bcd2be968f3446a7'
const docker = async (...args) =>
  (
    await execute('docker', args, {
      env: { ...process.env, POSTGRES_PASSWORD: password, VALKEYCLI_AUTH: password },
      timeout: 120000,
    })
  ).stdout.trim()

async function start(port, image, command, probe) {
  const id = await docker(
    'create',
    '--cpus',
    '0.5',
    '--memory',
    '256m',
    '-p',
    '127.0.0.1::' + port,
    '-e',
    port === 5432 ? 'POSTGRES_PASSWORD' : 'VALKEYCLI_AUTH',
    image,
    ...command,
  )
  assert.match(id, /^[a-f0-9]{64}$/)
  created.push(id)
  await docker('start', id)
  const until = performance.now() + 60000
  while (performance.now() < until) {
    if (
      // oxlint-disable-next-line no-await-in-loop -- 按服务就绪顺序检查
      await docker('exec', id, ...probe).then(
        () => true,
        () => false,
      )
    ) {
      return docker('port', id, String(port))
    }
    // oxlint-disable-next-line no-await-in-loop
    await delay(300)
  }
  throw new Error('独立服务未就绪')
}

async function verify(sql, redis, postgresUrl, redisUrl) {
  const secret = randomUUID()
  const base = ['--apply', '--stopped', '--backed-up']
  const run = async (from, expected, args = base, endpoint = redisUrl) => {
    const result = await execute(
      process.execPath,
      [resolve(import.meta.dirname, 'state-transfer.mjs'), '--from', from, ...args],
      {
        env: {
          ...process.env,
          STATE_TRANSFER_POSTGRES_URL: postgresUrl,
          STATE_TRANSFER_REDIS_URL: endpoint,
        },
        timeout: 30000,
      },
    ).then(
      (r) => ({ ...r, code: 0 }),
      (e) => ({ stderr: e.stderr, stdout: e.stdout, code: e.code }),
    )
    for (const value of [secret, password]) {
      assert.equal((result.stdout + result.stderr).includes(value), false)
    }
    if (expected) {
      assert.equal(result.code, 1)
      assert.match(result.stderr, expected)
      assert.equal(result.stdout, '')
    } else {
      assert.equal(result.code, 0, result.stderr)
      assert.equal(result.stderr, '')
      assert.deepEqual(JSON.parse(result.stdout), {
        from,
        apply: args.includes('--apply'),
        counters: 6,
        login: 2,
        versions: 3,
        daily: 1,
      })
    }
  }
  const now = Number((await redis.time())[0]) * 1000
  const expires = now + 1800000
  const today = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
  const quota = 'ai:quota:' + secret + ':' + today
  const fail = 'auth:login:fail:uid:' + secret
  const lock = 'auth:login:lock:uid:' + secret
  const global = 'authz:ver'
  const counters = new Map([
    [global, '3'],
    ['authz:ver:tenant', '5'],
    ['authz:uver:tenant:' + secret, '8'],
    [quota, '17'],
    [fail, '6'],
    [lock, '6'],
  ])
  const ephemeral = [
    'session:',
    'session:id:',
    'session-epoch:',
    'captcha:cap:challenge:',
    'step-up:proof:',
    'step-up:challenge:',
    'cache:',
    'authz:principal:',
    'external:handoff:',
  ]
  await redis.mset([...counters].flat())
  await Promise.all([quota, fail, lock].map((key) => redis.pexpireat(key, expires)))
  await Promise.all(ephemeral.map((prefix) => redis.set(prefix + secret, secret)))
  await redis.zadd('active-sessions:' + secret, expires, secret)
  await redis.hset('dbsc:session:' + secret, 'publicKey', secret)
  await redis.sadd('ai:quota:settled:' + secret, secret)
  await run('redis', /停写|stopped/, ['--apply'])
  await run('redis', /backed-up/, ['--apply', '--stopped'])
  await run('redis', /未确认成功/, [], redisUrl.replace(/\/0$/, '/99999'))
  await sql`insert into verification(identifier,value,expires_at) values (${secret},${secret},clock_timestamp()+interval '1 minute')`
  await run('redis', /有效验证/)
  await sql`update verification set expires_at=clock_timestamp() where identifier=${secret}`
  await sql`insert into state_events(channel,message,expires_at) values ('test',${secret},clock_timestamp())`
  await run('redis', /非空/)
  await sql`delete from state_events where channel='test'`
  for (const prefix of [
    'lock:',
    'step-up:attempts:',
    'step-up:otp:',
    'external:[',
    'ratelimit:auth:',
    'fastify-rate-limit-',
    'ai:prediction:claim:',
    'ai:proposal:explain:',
    'unknown:',
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- 逐个窗口验证，避免多个拦截原因互相掩盖
    await (async () => {
      await redis.set(prefix + secret, '1', 'EX', 60)
      await run('redis', prefix === 'unknown:' ? /未识别/ : /窗口/)
      await redis.del(prefix + secret)
    })()
  }
  await redis.set(fail, 'bad-counter', 'KEEPTTL')
  await run('redis', /计数值/)
  await redis.set(fail, '6', 'KEEPTTL')
  const active = 'ai:active:' + secret
  const rate = 'ai:rate:' + secret
  const reserved = 'ai:inflight:' + secret
  await redis.zadd(active, expires, secret)
  await run('redis', /活动流/)
  await redis.zadd(active, 1, secret)
  await redis.zadd(rate, expires - 1800000, secret)
  await run('redis', /滑动窗口/)
  await redis.zadd(rate, 1, secret)
  await redis.hset(reserved, secret, '12:' + expires)
  await run('redis', /AI 预留/)
  await redis.hset(reserved, secret, '12:1')
  await run('redis', null, [])
  assert.equal((await sql`select key from state_entries`).length, 0)
  // 在真实目标表上制造写入错误，验证整批回滚。
  await sql`alter table state_entries add constraint test_rollback check (value <> '17')`
  await run('redis', /未确认成功/)
  assert.equal((await sql`select key from state_entries`).length, 0)
  await sql`alter table state_entries drop constraint test_rollback`
  await run('redis')
  await run('redis', /非空/)
  assert.equal(await redis.get('session:' + secret), secret)
  assert.equal(await redis.hget('dbsc:session:' + secret, 'publicKey'), secret)
  assert.equal(await redis.get(quota), '17')
  const imported =
    await sql`select key,value,ceil(extract(epoch from expires_at)*1000)::bigint as expiry from state_entries`
  assert.equal(imported.length, counters.size)
  for (const row of imported) {
    assert.equal(row.value, counters.get(row.key))
    assert.equal(row.expiry, row.key.startsWith('authz:') ? null : String(expires))
  }
  await run('postgres', /非空/)
  await redis.select(1)
  const target = redisUrl.replace(/\/0$/, '/1')
  const back = (expected, params = base, url = target) => run('postgres', expected, params, url)
  // 切换共享状态不应读取、转移或修改业务主库中的会话。
  await sql`insert into "user"(username,name) values (${secret}, '迁移校验')`
  await sql`insert into "session"(user_id,token,expires_at)
    select id,${secret},clock_timestamp()+interval '1 hour' from "user" where username=${secret}`
  await sql`insert into state_entries(key,value,expires_at) values (${'http:' + secret},'1',clock_timestamp()+interval '1 minute')`
  await back(/窗口/)
  await sql`update state_entries set expires_at=clock_timestamp() where key=${'http:' + secret}`
  await sql`insert into state_entries(key,value) values (${'step-up:proof:' + secret},${secret})`
  await sql`insert into state_leases(resource,owner,expires_at) values ('test',uuidv7(),clock_timestamp()+interval '1 minute')`
  await back(/租约/)
  await sql`update state_leases set expires_at=clock_timestamp()`
  await sql`insert into state_usage(key,subject,kind,units,expires_at) values ('check','day','reserved',2,clock_timestamp()+interval '1 hour')`
  await back(/预留/)
  await sql`update state_usage set kind='active'`
  await back(/活动流/)
  await sql`update state_usage set kind='rate'`
  await back(/滑动窗口/)
  await sql`update state_usage set kind='settled'`
  await sql`update state_entries set value='19' where key=${quota}`
  counters.set(quota, '19')
  await back(null, [])
  assert.equal(await redis.dbsize(), 0)
  // 允许写版本键，禁止写其余计数，验证目标 ACL 拒绝后没有半批数据。
  await redis.acl(
    'SETUSER',
    'limited',
    'on',
    '>' + password,
    '~*',
    '+@all',
    '-set',
    '(+set ~authz:*)',
  )
  await back(/原子写入/, base, target.replace('redis://:', 'redis://limited:'))
  assert.equal(await redis.dbsize(), 0)
  await back()
  await back(/非空/)
  assert.equal(await redis.dbsize(), counters.size)
  const names = [...counters.keys()]
  assert.deepEqual(await redis.mget(names), [...counters.values()])
  assert.deepEqual(
    await Promise.all(names.map((key) => redis.pexpiretime(key))),
    names.map((key) => (key.startsWith('authz:') ? -1 : expires)),
  )
  assert.equal(await redis.get('session:' + secret), null)
  assert.equal(await redis.get('step-up:proof:' + secret), null)
  assert.equal((await sql`select id from "session" where token=${secret}`).length, 1)
  await redis.select(0)
  assert.equal(await redis.get(quota), '17')
  process.stdout.write(
    'PostgreSQL 18 与 Valkey 双向切换、锁定和额度对账、过期窗口、敏感数据隔离与写入失败回滚通过\n',
  )
}

try {
  const pgAddress = await start(5432, pg, [], ['pg_isready', '-U', 'postgres', '-h', '127.0.0.1'])
  const redisAddress = await start(
    6379,
    valkey,
    ['sh', '-ec', 'printf "requirepass %s\\n" "$VALKEYCLI_AUTH" | exec valkey-server -'],
    ['valkey-cli', 'ping'],
  )
  const owner = 'postgres://postgres:' + password + '@' + pgAddress + '/postgres'
  const redisUrl = 'redis://:' + password + '@' + redisAddress + '/0'
  const sql = postgres(owner, { max: 1, onnotice: () => {} })
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 0, retryStrategy: () => null })
  try {
    await sql.unsafe(
      `create role state_app login password '${password}' nosuperuser nobypassrls nocreatedb nocreaterole`,
    )
    await sql`alter default privileges in schema public grant select,insert,update,delete on tables to state_app`
    await migratePostgres(owner, resolve(import.meta.dirname, '../../../libs/db/migrations'))
    await verify(sql, redis, owner.replace('//postgres:', '//state_app:'), redisUrl)
  } finally {
    redis.disconnect()
    await sql.end({ timeout: 2 })
  }
} finally {
  await Promise.all(created.map((id) => docker('rm', '-f', '-v', id)))
}
