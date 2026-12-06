import { randomUUID } from 'node:crypto'

import { Clock, Effect, Semaphore } from 'effect'

import { appError } from '#shared/errors'

import { RedisService, type RedisServiceShape } from './redis.layer.ts'

const ACQUIRE = `
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local budget = tonumber(ARGV[3])
local reserved = tonumber(ARGV[5]) or 0
local raw = redis.call('GET', KEYS[3])
local used = 0
if raw ~= false then
  used = tonumber(raw)
  if used == nil then return 86400 end
end
if budget > 0 and used >= budget then return 86400 end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= 2 then
  local active = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return math.max(1, math.ceil((tonumber(active[2]) - now) / 1000))
end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - 60000)
if redis.call('ZCARD', KEYS[2]) >= 20 then
  local first = redis.call('ZRANGE', KEYS[2], 0, 0, 'WITHSCORES')
  return math.max(1, math.ceil((tonumber(first[2]) + 60000 - now) / 1000))
end
redis.call('ZADD', KEYS[1], now + ttl, ARGV[4])
if redis.call('PTTL', KEYS[1]) < ttl then redis.call('PEXPIRE', KEYS[1], ttl) end
redis.call('ZADD', KEYS[2], now, ARGV[4])
redis.call('EXPIRE', KEYS[2], 60)
if reserved > 0 then
  redis.call('INCRBY', KEYS[3], reserved)
  redis.call('EXPIRE', KEYS[3], 172800, 'NX')
end
return 0
`

const FINISH = `
local delta = tonumber(ARGV[2]) or 0
redis.call('ZREM', KEYS[1], ARGV[1])
if delta > 0 then
  redis.call('INCRBY', KEYS[2], delta)
  redis.call('EXPIRE', KEYS[2], 172800, 'NX')
elseif delta < 0 then
  local raw = redis.call('GET', KEYS[2])
  local current = 0
  if raw ~= false then current = tonumber(raw) or 0 end
  local next = current + delta
  if next < 0 then next = 0 end
  redis.call('SET', KEYS[2], next, 'EX', 172800)
end
return 0
`

/** 结算值统一收敛为有限非负整数：脏值（NaN/Infinity/负数）按 0 计，小数截断，避免写坏配额键。 */
function sanitizeTokenCount(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER)
    : 0
}

type LocalLimit = { active: Map<string, number>; attempts: number[] }
const localLimits = new WeakMap<RedisServiceShape, Map<string, LocalLimit>>()
/** 无 Redis 客户端（Stub/单机）时，配额键的读改写必须串行，避免并发流的预留与结算相互覆盖。 */
const fallbackGate = Semaphore.makeUnsafe(1)

function acquireInMemory(
  redis: RedisServiceShape,
  userId: string,
  id: string,
  nowMs: number,
  ttl: number,
) {
  const users = localLimits.get(redis) ?? new Map<string, LocalLimit>()
  const limits = users.get(userId) ?? { active: new Map<string, number>(), attempts: [] }
  for (const [key, deadline] of limits.active) {
    if (deadline <= nowMs) {
      limits.active.delete(key)
    }
  }
  if (limits.active.size >= 2) {
    return Math.max(1, Math.ceil((Math.min(...limits.active.values()) - nowMs) / 1_000))
  }
  limits.attempts = limits.attempts.filter((time) => time > nowMs - 60_000)
  if (limits.attempts.length >= 20) {
    return Math.max(1, Math.ceil(((limits.attempts[0] ?? nowMs) + 60_000 - nowMs) / 1_000))
  }
  limits.active.set(id, nowMs + ttl)
  limits.attempts.push(nowMs)
  users.set(userId, limits)
  localLimits.set(redis, users)
  return 0
}

const readFallbackQuota = Effect.fnUntraced(function* (redis: RedisServiceShape, quotaKey: string) {
  const raw = yield* redis.get(quotaKey)
  if (raw === null) {
    return 0
  }
  const used = Number(raw)
  // 区分「键缺失」与「键被写坏」：脏值严禁按 0 兜底放行。
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(used)) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'AI 每日配额计数已损坏，拒绝继续放行',
    })
  }
  return used
})

export const acquireAiStream = Effect.fnUntraced(function* (
  userId: string,
  timeoutMs: number,
  budget: number,
  estimatedTokens = 0,
) {
  const redis = yield* RedisService
  const now = yield* Clock.currentTimeMillis
  const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
  const quotaKey = `ai:quota:${userId}:${day}`
  const activeKey = `ai:active:${userId}`
  const rateKey = `ai:rate:${userId}`
  const id = randomUUID()
  const ttl = timeoutMs + 5_000
  // 仅在启用日额度时预留估算用量，额度为 0（不限量）保持原有零写入行为。
  const reserved = budget > 0 ? sanitizeTokenCount(estimatedTokens) : 0
  const client = redis.rawClient
  if (client) {
    const retryAfterSeconds = yield* Effect.tryPromise({
      try: async () =>
        Number(
          await client.eval(
            ACQUIRE,
            3,
            activeKey,
            rateKey,
            quotaKey,
            now,
            ttl,
            budget,
            id,
            reserved,
          ),
        ),
      catch: () => appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
    })
    if (retryAfterSeconds > 0) {
      return yield* appError('RATE_LIMITED', { retryAfterSeconds })
    }
    return (tokens: number) =>
      Effect.tryPromise({
        try: async () => {
          const delta = sanitizeTokenCount(tokens) - reserved
          await client.eval(FINISH, 2, activeKey, quotaKey, id, delta)
        },
        catch: () =>
          appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
      })
  }

  return yield* fallbackGate.withPermits(1)(
    Effect.gen(function* () {
      const used = yield* readFallbackQuota(redis, quotaKey)
      if (budget > 0 && used >= budget) {
        return yield* appError('RATE_LIMITED', { retryAfterSeconds: 86_400 })
      }
      const retryAfterSeconds = acquireInMemory(redis, userId, id, now, ttl)
      if (retryAfterSeconds > 0) {
        return yield* appError('RATE_LIMITED', { retryAfterSeconds })
      }
      if (reserved > 0) {
        yield* redis.set(quotaKey, String(used + reserved), 172_800)
      }
      return (tokens: number) =>
        fallbackGate
          .withPermits(1)(
            Effect.gen(function* () {
              const delta = sanitizeTokenCount(tokens) - reserved
              if (delta !== 0) {
                const current = yield* readFallbackQuota(redis, quotaKey)
                // 预留高估时按差额回补，且配额键永不为负。
                yield* redis.set(quotaKey, String(Math.max(0, current + delta)), 172_800)
              }
            }),
          )
          .pipe(
            // 配额写入失败也必须归还活跃槽位，避免连接永久占满。
            Effect.ensuring(
              Effect.sync(() => {
                localLimits.get(redis)?.get(userId)?.active.delete(id)
              }),
            ),
          )
    }),
  )
})
