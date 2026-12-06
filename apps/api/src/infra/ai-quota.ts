import { randomUUID } from 'node:crypto'

import { Clock, Effect } from 'effect'

import { appError } from '#shared/errors'

import { RedisService, type RedisServiceShape } from './redis.layer.ts'

const ACQUIRE = `
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local budget = tonumber(ARGV[3])
if budget > 0 and tonumber(redis.call('GET', KEYS[3]) or '0') >= budget then return 86400 end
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
return 0
`

const FINISH = `
redis.call('ZREM', KEYS[1], ARGV[1])
if tonumber(ARGV[2]) > 0 then
  redis.call('INCRBY', KEYS[2], ARGV[2])
  redis.call('EXPIRE', KEYS[2], 172800, 'NX')
end
return 0
`

type LocalLimit = { active: Map<string, number>; attempts: number[] }
const localLimits = new WeakMap<RedisServiceShape, Map<string, LocalLimit>>()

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

export const acquireAiStream = Effect.fnUntraced(function* (
  userId: string,
  timeoutMs: number,
  budget: number,
) {
  const redis = yield* RedisService
  const now = yield* Clock.currentTimeMillis
  const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
  const quotaKey = `ai:quota:${userId}:${day}`
  const activeKey = `ai:active:${userId}`
  const rateKey = `ai:rate:${userId}`
  const id = randomUUID()
  const ttl = timeoutMs + 5_000
  const client = redis.rawClient
  if (client) {
    const retryAfterSeconds = yield* Effect.tryPromise({
      try: async () =>
        Number(await client.eval(ACQUIRE, 3, activeKey, rateKey, quotaKey, now, ttl, budget, id)),
      catch: () => appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
    })
    if (retryAfterSeconds > 0) {
      return yield* appError('RATE_LIMITED', { retryAfterSeconds })
    }
    return (tokens: number) =>
      Effect.tryPromise({
        try: async () => {
          await client.eval(FINISH, 2, activeKey, quotaKey, id, tokens)
        },
        catch: () =>
          appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
      })
  }

  const used = Number(yield* redis.get(quotaKey))
  if (budget > 0 && used >= budget) {
    return yield* appError('RATE_LIMITED', { retryAfterSeconds: 86_400 })
  }
  const retryAfterSeconds = acquireInMemory(redis, userId, id, now, ttl)
  if (retryAfterSeconds > 0) {
    return yield* appError('RATE_LIMITED', { retryAfterSeconds })
  }
  return (tokens: number) =>
    Effect.gen(function* () {
      if (tokens > 0) {
        const count = Number(yield* redis.get(quotaKey))
        yield* redis.set(quotaKey, String(count + tokens), 172_800)
      }
      localLimits.get(redis)?.get(userId)?.active.delete(id)
    })
})
