// 只在停写窗口执行。没有默认连接、清库选项或序列化会话的路径。
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { isDeepStrictEqual, parseArgs } from 'node:util'

import { Redis } from 'ioredis'
import postgres from 'postgres'

const maxEntries = 50000
const maxCounters = 10000
const maxPayloadBytes = 4 * 1024 * 1024
const maxClockErrorMs = 500

class Refusal extends Error {}
function requireCondition(value, message) {
  if (!value) {
    throw new Refusal(message)
  }
}

function classify(key) {
  if (/^authz:(?:ver(?::.+)?|uver:.+)$/.test(key)) {
    return 'version'
  }
  if (/^auth:login:(?:lock|fail):.+$/.test(key)) {
    return 'login'
  }
  if (key.startsWith('ai:quota:settled:')) {
    return 'discard'
  }
  if (/^ai:quota:.+:\d{4}-\d{2}-\d{2}$/.test(key)) {
    return 'daily'
  }
  if (
    /^(?:fastify-rate-limit-|http:|ratelimit:|step-up:(?:attempts|otp):|external:\[|ai:(?:proposal:explain|prediction:claim):)/.test(
      key,
    )
  ) {
    return 'window'
  }
  if (
    /^(?:session:|session-epoch:|revoked-sessions-before:|active-sessions:|dbsc:|verification:|captcha:|step-up:(?:proof|challenge):|external:handoff:|cache:|authz:principal:|ai:prediction:)/.test(
      key,
    )
  ) {
    return 'discard'
  }
  return 'unknown'
}

function collect(rows, key, value, expires) {
  const kind = classify(key)
  requireCondition(kind !== 'unknown', '存在未识别的状态键，请核实来源和版本')
  if (kind === 'discard') {
    return
  }
  requireCondition(kind !== 'window', '限流或操作去重窗口仍然有效，请排空后重试')
  requireCondition(
    /^(?:0|[1-9]\d*)$/.test(value) &&
      Number.isSafeInteger(Number(value)) &&
      (kind === 'version' ? expires === null : Number.isSafeInteger(expires) && expires > 0),
    '计数值或过期时间异常，须先对账',
  )
  rows.set(key, { key, value, expires })
  requireCondition(rows.size <= maxCounters, '待迁计数超过单次原子写入上限')
}

async function clock(tx, redis) {
  const start = performance.now()
  const [[{ millis }], [seconds, micros]] = await Promise.all([
    tx`select floor(extract(epoch from clock_timestamp())*1000)::bigint as millis`,
    redis.time(),
  ])
  const redisNow = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
  requireCondition(
    Math.abs(Number(millis) - redisNow) + performance.now() - start <= maxClockErrorMs,
    '时钟偏差或通信延迟过大，请先同步两端时钟',
  )
  return redisNow
}

async function readPostgres(tx) {
  const [{ pending }] = await tx`select
    exists(select 1 from state_leases where expires_at > clock_timestamp()) or
    exists(select 1 from state_usage where kind <> 'settled' and expires_at > clock_timestamp()) as pending`
  requireCondition(!pending, '仍有租约、AI 活动流、滑动窗口或预留，须先排空或对账')
  const data = await tx`select key,
    case when key like 'authz:ver%' or key like 'authz:uver:%' or key like 'auth:login:%'
      or key like 'ai:quota:%' then value end as value,
    ceil(extract(epoch from expires_at)*1000)::bigint as expiry
    from state_entries where expires_at is null or expires_at > clock_timestamp() limit ${maxEntries + 1}`
  requireCondition(data.length <= maxEntries, '状态键过多，请单独安排大容量迁移')
  const rows = new Map()
  for (const { key, value, expiry } of data) {
    collect(rows, key, value, expiry === null ? null : Number(expiry))
  }
  return rows
}

// 只读取计数及窗口元数据，避免把会话、设备公钥和一次性凭证的内容带离源端。
async function readRedis(redis, now) {
  const rows = new Map()
  const visited = new Set()
  let cursor = '0'
  do {
    // oxlint-disable-next-line no-await-in-loop -- 后续扫描必须使用上一页游标
    const [next, keys] = await redis.scan(cursor, 'COUNT', 256)
    cursor = next
    const pipeline = redis.pipeline()
    const checks = []
    for (const key of keys) {
      if (visited.has(key)) {
        continue
      }
      visited.add(key)
      requireCondition(visited.size <= maxEntries, '状态键过多，请单独安排大容量迁移')
      requireCondition(!key.includes('\uFFFD') && !key.includes('\0'), '状态键编码异常')
      const kind = classify(key)
      if (kind === 'discard') {
        continue
      }
      if (key.startsWith('ai:inflight:')) {
        pipeline.hvals(key)
        checks.push((take) => {
          const values = take()
          for (const field of values) {
            const match = /^\d+:(\d+)$/.exec(field)
            requireCondition(match && Number(match[1]) <= now, '仍有 AI 预留或异常记录，须先对账')
          }
        })
      } else if (key.startsWith('ai:active:') || key.startsWith('ai:rate:')) {
        const cutoff = key.startsWith('ai:rate:') ? now - 60000 : now
        pipeline.zcount(key, '(' + cutoff, '+inf')
        checks.push((take) =>
          requireCondition(take() === 0, '仍有 AI 活动流或滑动窗口，请排空后重试'),
        )
      } else if (key.startsWith('lock:') || kind === 'window') {
        pipeline.exists(key)
        checks.push((take) =>
          requireCondition(take() === 0, '仍有租约、限流或操作去重窗口，请排空后重试'),
        )
      } else {
        requireCondition(kind !== 'unknown', '存在未识别的状态键，请核实来源和版本')
        pipeline.get(key).pexpiretime(key)
        checks.push((take) => {
          const value = take()
          const expiry = take()
          if (expiry !== -2) {
            requireCondition(value !== null, '停写期间计数发生变化')
            collect(rows, key, value, expiry === -1 ? null : expiry)
          }
        })
      }
    }
    if (checks.length) {
      // oxlint-disable-next-line no-await-in-loop -- 每页独立校验，限制管道和内存开销
      const responses = await pipeline.exec()
      requireCondition(
        responses && responses.every(([error]) => !error),
        '读取状态失败，请核实键类型、命令权限和版本',
      )
      let index = 0
      const take = () => responses[index++][1]
      for (const check of checks) {
        check(take)
      }
    }
  } while (cursor !== '0')
  return rows
}

async function emptyPostgres(tx) {
  const [{ occupied }] = await tx`select exists(select 1 from state_entries)
    or exists(select 1 from state_events) or exists(select 1 from state_sessions)
    or exists(select 1 from state_usage) or exists(select 1 from state_leases) as occupied`
  requireCondition(!occupied, '目标 PostgreSQL 状态表非空，禁止覆盖或复用旧状态')
}

// Redis 脚本发生运行时错误不会自动回滚。先校验清理权限，失败时只撤销本次成功的 SET NX。
const writeRedis = `
if redis.call('DBSIZE') ~= 0 then return -1 end
for i,key in ipairs(KEYS) do
  for _,cmd in ipairs({'DEL','GET','PEXPIRETIME'}) do
    if not redis.acl_check_cmd(cmd,key) then return -2 end
  end
end
local function rollback(count)
  for j=1,count do redis.call('DEL',KEYS[j]) end
  return -2
end
for i,key in ipairs(KEYS) do
  local exp = ARGV[2*i]
  local res
  if exp == '' then
    res = redis.pcall('SET',key,ARGV[2*i-1],'NX')
  else
    res = redis.pcall('SET',key,ARGV[2*i-1],'NX','PXAT',exp)
  end
  if not res or res.err then return rollback(i-1) end
  local expected = exp == '' and -1 or tonumber(exp)
  if redis.pcall('GET',key) ~= ARGV[2*i-1] or redis.pcall('PEXPIRETIME',key) ~= expected then
    return rollback(i)
  end
end
return #KEYS
`

async function transfer(tx, redis, from, apply) {
  const [{ version, replica }] =
    await tx`select current_setting('server_version_num')::int as version,
    pg_is_in_recovery() as replica`
  requireCondition(version >= 180000 && version < 190000 && !replica, '需要 PostgreSQL 18 主库')
  requireCondition((await redis.role())[0] === 'master', '需要独立 Redis 或 Valkey 主库')
  if (from === 'redis') {
    await tx`lock table state_entries,state_sessions,state_events,state_leases,state_usage,verification in share row exclusive mode nowait`
    await emptyPostgres(tx)
  } else {
    await tx`lock table state_entries,state_sessions,state_events,state_leases,state_usage,verification in share mode nowait`
    requireCondition((await redis.dbsize()) === 0, '目标 Redis 逻辑库非空，禁止覆盖或复用旧状态')
  }
  // Better Auth 将部分挑战保存在业务库，切换共享状态后也不能让它们继续生效。
  const [{ pending }] =
    await tx`select exists(select 1 from verification where expires_at>clock_timestamp()) as pending`
  requireCondition(!pending, '业务库仍有有效验证记录，请等待到期或通过受控流程吊销')
  const now = await clock(tx, redis)
  const source = from === 'redis' ? await readRedis(redis, now) : await readPostgres(tx)
  const fresh = (rows, at) =>
    new Map([...rows].filter(([, row]) => row.expires === null || row.expires > at))
  if (apply && from === 'redis') {
    const recheck = await readRedis(redis, await clock(tx, redis))
    const checkedAt = await clock(tx, redis)
    requireCondition(
      isDeepStrictEqual(fresh(source, checkedAt), fresh(recheck, checkedAt)),
      '停写期间计数发生变化，拒绝切换',
    )
  }
  const rows = [...fresh(source, await clock(tx, redis)).values()]
  requireCondition(
    Buffer.byteLength(JSON.stringify(rows)) <= maxPayloadBytes,
    '计数总量超过单次原子写入上限',
  )
  if (apply) {
    if (from === 'redis') {
      const inserted = await tx`insert into state_entries(key,value,expires_at)
        select key,value,to_timestamp(expires::double precision/1000)
        from jsonb_to_recordset(${tx.json(rows)}::jsonb) as batch(key text,value text,expires bigint)
        returning key,value,ceil(extract(epoch from expires_at)*1000)::bigint as expiry`
      requireCondition(
        inserted.count === rows.length &&
          inserted.every(({ key, value, expiry }) => {
            const original = source.get(key)
            return (
              original?.value === value &&
              original.expires === (expiry === null ? null : Number(expiry))
            )
          }),
        'PostgreSQL 写入对账失败',
      )
    } else {
      const written = await redis.eval(
        writeRedis,
        rows.length,
        ...rows.map((r) => r.key),
        ...rows.flatMap((r) => [r.value, r.expires ?? '']),
      )
      requireCondition(written === rows.length, 'Redis 原子写入失败，请复核目标库隔离和权限')
    }
  }
  return {
    from,
    apply,
    counters: rows.length,
    login: rows.filter((r) => classify(r.key) === 'login').length,
    versions: rows.filter((r) => classify(r.key) === 'version').length,
    daily: rows.filter((r) => classify(r.key) === 'daily').length,
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      apply: { type: 'boolean' },
      stopped: { type: 'boolean' },
      'backed-up': { type: 'boolean' },
    },
  })
  requireCondition(
    ['redis', 'postgres'].includes(values.from),
    '请指定 --from redis 或 --from postgres',
  )
  requireCondition(
    !values.apply || (values.stopped && values['backed-up']),
    '写入需要同时确认 --stopped 与 --backed-up',
  )
  const pgUrl = process.env.STATE_TRANSFER_POSTGRES_URL
  const redisUrl = process.env.STATE_TRANSFER_REDIS_URL
  requireCondition(
    /^postgres(?:ql)?:\/\//.test(pgUrl) && /^rediss?:\/\//.test(redisUrl),
    '请通过专用环境变量指定两端连接',
  )
  const database = new URL(pgUrl)
  requireCondition(
    database.hostname && database.pathname.length > 1,
    '请显式指定 PostgreSQL 主机和业务库名',
  )
  const endpoint = new URL(redisUrl)
  requireCondition(
    endpoint.hostname && /^\/\d+$/.test(endpoint.pathname) && !endpoint.search && !endpoint.hash,
    '请指定独立 Redis 逻辑库编号，禁止使用连接查询参数',
  )
  const sql = postgres(pgUrl, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: {
      application_name: 'verluma-state-transfer',
      statement_timeout: 15000,
      idle_in_transaction_session_timeout: 60000,
    },
  })
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    commandTimeout: 15000,
    connectTimeout: 5000,
  })
  redis.on('error', () => {})
  try {
    await redis.connect()
    // 握手阶段的 SELECT 失败可能只触发 error 事件。再次显式确认，禁止误用 0 号库。
    await redis.select(Number(endpoint.pathname.slice(1)))
    const report = await sql.begin((tx) => transfer(tx, redis, values.from, Boolean(values.apply)))
    process.stdout.write(JSON.stringify(report) + '\n')
  } finally {
    redis.disconnect()
    await sql.end({ timeout: 2 })
  }
}

try {
  await main()
} catch (cause) {
  // 驱动错误可包含地址、原始键、计数主体或参数，禁止原样输出。
  process.stderr.write(
    (cause instanceof Refusal
      ? cause.message
      : '状态切换未确认成功，请保持停写，核查参数、连接、权限、表结构及目标库内容') + '\n',
  )
  process.exitCode = 1
}
