import { randomUUID } from 'node:crypto'

import { Clock, Context, Effect } from 'effect'

import { appError, type AppError } from '#shared/errors'

import { RedisService } from './redis.layer.ts'

const READ_VALIDATED_USED_LUA = `
local raw = redis.call('GET', KEYS[3])
local used = 0
if raw ~= false then
  if not string.match(raw, '^%d+$') then return -1 end
  used = tonumber(raw)
  if used == nil or used < 0 or math.floor(used) ~= used then return -1 end
end
`

const SUM_ACTIVE_INFLIGHT_LUA = `
local inflight = 0
local entries = redis.call('HGETALL', KEYS[4])
for i = 1, #entries, 2 do
  local field = entries[i]
  local val = entries[i + 1]
  local res, exp = string.match(val, '^(%d+):(%d+)$')
  if not res or not exp or tonumber(exp) <= now then
    redis.call('HDEL', KEYS[4], field)
  else
    inflight = inflight + tonumber(res)
  end
end
`

const ACQUIRE_STREAM = `
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local budget = tonumber(ARGV[3])
local requestId = ARGV[4]
local precheckReserve = tonumber(ARGV[5]) or 0
${READ_VALIDATED_USED_LUA}
if budget > 0 then
  ${SUM_ACTIVE_INFLIGHT_LUA}
  if used + inflight + precheckReserve > budget then
    return 86400
  end
end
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
redis.call('ZADD', KEYS[1], now + ttl, requestId)
if redis.call('PTTL', KEYS[1]) < ttl then redis.call('PEXPIRE', KEYS[1], ttl) end
redis.call('ZADD', KEYS[2], now, requestId)
redis.call('EXPIRE', KEYS[2], 60)
if budget > 0 and precheckReserve > 0 then
  redis.call('HSET', KEYS[4], requestId .. ':precheck', tostring(precheckReserve) .. ':' .. tostring(now + ttl))
  redis.call('EXPIRE', KEYS[4], 172800)
end
return 0
`

const RESERVE_STEP = `
local now = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local budget = tonumber(ARGV[3])
local requestId = ARGV[4]
local stepId = ARGV[5]
local stepReserve = tonumber(ARGV[6]) or 0
local raw = redis.call('GET', KEYS[1])
local used = 0
if raw ~= false then
  if not string.match(raw, '^%d+$') then return -1 end
  used = tonumber(raw)
  if used == nil or used < 0 or math.floor(used) ~= used then return -1 end
end
if redis.call('SISMEMBER', KEYS[3], stepId) == 1 then
  return 0
end
if redis.call('HEXISTS', KEYS[2], stepId) == 1 then
  return 0
end
local precheckField = requestId .. ':precheck'
redis.call('HDEL', KEYS[2], precheckField)
if budget > 0 then
  local inflight = 0
  local entries = redis.call('HGETALL', KEYS[2])
  for i = 1, #entries, 2 do
    local field = entries[i]
    local val = entries[i + 1]
    local res, exp = string.match(val, '^(%d+):(%d+)$')
    if not res or not exp or tonumber(exp) <= now then
      redis.call('HDEL', KEYS[2], field)
    else
      inflight = inflight + tonumber(res)
    end
  end
  if used + inflight + stepReserve > budget then
    return 86400
  end
  if stepReserve > 0 then
    redis.call('HSET', KEYS[2], stepId, tostring(stepReserve) .. ':' .. tostring(now + ttl))
    redis.call('EXPIRE', KEYS[2], 172800)
  end
end
return 0
`

const SETTLE_STEP = `
local stepId = ARGV[1]
local actual = tonumber(ARGV[2]) or 0
local requestId = ARGV[3]
if redis.call('SISMEMBER', KEYS[3], stepId) == 1 then
  return 0
end
redis.call('HDEL', KEYS[2], stepId, requestId .. ':precheck')
local raw = redis.call('GET', KEYS[1])
if raw ~= false then
  if not string.match(raw, '^%d+$') then return -1 end
  local used = tonumber(raw)
  if used == nil or used < 0 or math.floor(used) ~= used then return -1 end
end
if actual > 0 then
  redis.call('INCRBY', KEYS[1], actual)
  redis.call('EXPIRE', KEYS[1], 172800, 'NX')
end
redis.call('SADD', KEYS[3], stepId)
redis.call('EXPIRE', KEYS[3], 172800)
return 0
`

const RELEASE_STREAM = `
local requestId = ARGV[1]
redis.call('ZREM', KEYS[1], requestId)
local prefix = requestId .. ':'
local fields = redis.call('HKEYS', KEYS[2])
for i = 1, #fields do
  if string.sub(fields[i], 1, #prefix) == prefix then
    redis.call('HDEL', KEYS[2], fields[i])
  end
end
return 0
`

export const AI_QUOTA_SCRIPTS = {
  ACQUIRE_STREAM,
  RESERVE_STEP,
  SETTLE_STEP,
  RELEASE_STREAM,
} as const

/** 结算值统一收敛为有限非负整数：脏值（NaN/Infinity/负数）按 0 计，小数截断，避免写坏配额键。 */
function sanitizeTokenCount(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER)
    : 0
}

export interface AiQuotaHandle {
  readonly requestId: string
  readonly reserveStep: (
    stepNumber: number,
    estimatedInputTokens: number,
    maxOutputTokens: number,
  ) => Effect.Effect<number, AppError>
  readonly settleStep: (stepNumber: number, actualTokens: number) => Effect.Effect<void, AppError>
  readonly release: () => Effect.Effect<void, AppError>
}

interface AiQuotaBackendShape {
  readonly acquire: (
    userId: string,
    timeoutMs: number,
    budget: number,
    estimatedTokens?: number,
    lane?: 'prediction',
  ) => Effect.Effect<AiQuotaHandle, AppError>
}

/**
 * 可选的 AI 配额后端覆盖点（默认 `undefined`）：
 * - 生产态与常规测试不注入本引用，严格要求真实 Redis `rawClient`（fail-closed）；
 * - 仅限无容器本地开发入口（`pnpm dev:lite`）显式注入进程内配额后端。
 */
const AiQuotaBackend = Context.Reference<AiQuotaBackendShape | undefined>(
  '@verluma/api/AiQuotaBackend',
  { defaultValue: () => undefined },
)

/**
 * 创建与 Redis Lua 语义对齐的进程内 AI 配额后端，并以类型擦除的 `Context.Context<never>` 返回，
 * 供 `dev:lite` 经 `CoreAppLayerOptions.extraContext` 注入（生产入口不调用）。
 */
export function createInMemoryAiQuotaContext(): Context.Context<never> {
  const usedByDay = new Map<string, number>()
  const inflightByDay = new Map<
    string,
    Map<string, { readonly tokens: number; readonly expiresAt: number }>
  >()
  const settledByDay = new Map<string, Set<string>>()
  const activeByUser = new Map<string, Map<string, number>>()
  const rateByUser = new Map<string, Map<string, number>>()

  const pruneAndSumInflight = (inflightKey: string, now: number): number => {
    const entries = inflightByDay.get(inflightKey)
    if (!entries) {
      return 0
    }
    let sum = 0
    for (const [field, entry] of entries.entries()) {
      if (entry.expiresAt <= now) {
        entries.delete(field)
      } else {
        sum += entry.tokens
      }
    }
    return sum
  }

  const backend: AiQuotaBackendShape = {
    acquire: Effect.fnUntraced(function* (userId, timeoutMs, budget, estimatedTokens = 0, lane) {
      const now = yield* Clock.currentTimeMillis
      const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
      const dayKey = `${userId}:${day}`
      const requestId = randomUUID()
      const ttl = timeoutMs + 5_000
      const safeBudget = sanitizeTokenCount(budget)
      const precheckReserve = safeBudget > 0 ? sanitizeTokenCount(estimatedTokens) : 0

      if (safeBudget > 0) {
        const used = usedByDay.get(dayKey) ?? 0
        const inflight = pruneAndSumInflight(dayKey, now)
        if (used + inflight + precheckReserve > safeBudget) {
          return yield* appError('RATE_LIMITED', { retryAfterSeconds: 86_400 })
        }
      }

      const streamKey = lane ? `${lane}:${userId}` : userId
      const active = activeByUser.get(streamKey) ?? new Map<string, number>()
      for (const [id, exp] of active.entries()) {
        if (exp <= now) {
          active.delete(id)
        }
      }
      if (active.size >= 2) {
        const earliest = Math.min(...active.values())
        return yield* appError('RATE_LIMITED', {
          retryAfterSeconds: Math.max(1, Math.ceil((earliest - now) / 1_000)),
        })
      }

      const rate = rateByUser.get(streamKey) ?? new Map<string, number>()
      for (const [id, ts] of rate.entries()) {
        if (ts <= now - 60_000) {
          rate.delete(id)
        }
      }
      if (rate.size >= 20) {
        const earliest = Math.min(...rate.values())
        return yield* appError('RATE_LIMITED', {
          retryAfterSeconds: Math.max(1, Math.ceil((earliest + 60_000 - now) / 1_000)),
        })
      }

      active.set(requestId, now + ttl)
      activeByUser.set(streamKey, active)
      rate.set(requestId, now)
      rateByUser.set(streamKey, rate)
      if (safeBudget > 0 && precheckReserve > 0) {
        const entries = inflightByDay.get(dayKey) ?? new Map()
        entries.set(`${requestId}:precheck`, { tokens: precheckReserve, expiresAt: now + ttl })
        inflightByDay.set(dayKey, entries)
      }

      return {
        requestId,
        reserveStep: (stepNumber, estimatedInputTokens, maxOutputTokens) =>
          Effect.gen(function* () {
            const stepId = `${requestId}:${stepNumber}`
            const stepReserve =
              safeBudget > 0
                ? sanitizeTokenCount(estimatedInputTokens) + sanitizeTokenCount(maxOutputTokens)
                : 0
            const stepNow = yield* Clock.currentTimeMillis
            const settled = settledByDay.get(dayKey)
            if (settled?.has(stepId)) {
              return stepReserve
            }
            const entries = inflightByDay.get(dayKey) ?? new Map()
            if (entries.has(stepId)) {
              return stepReserve
            }
            entries.delete(`${requestId}:precheck`)
            if (safeBudget > 0) {
              const used = usedByDay.get(dayKey) ?? 0
              const inflight = pruneAndSumInflight(dayKey, stepNow)
              if (used + inflight + stepReserve > safeBudget) {
                return yield* appError('RATE_LIMITED', { retryAfterSeconds: 86_400 })
              }
              if (stepReserve > 0) {
                entries.set(stepId, { tokens: stepReserve, expiresAt: stepNow + ttl })
                inflightByDay.set(dayKey, entries)
              }
            }
            return stepReserve
          }),
        settleStep: (stepNumber, actualTokens) =>
          Effect.sync(() => {
            const stepId = `${requestId}:${stepNumber}`
            const settled = settledByDay.get(dayKey) ?? new Set<string>()
            if (settled.has(stepId)) {
              return
            }
            const entries = inflightByDay.get(dayKey)
            entries?.delete(stepId)
            entries?.delete(`${requestId}:precheck`)
            const settledTokens = safeBudget > 0 ? sanitizeTokenCount(actualTokens) : 0
            if (settledTokens > 0) {
              usedByDay.set(dayKey, (usedByDay.get(dayKey) ?? 0) + settledTokens)
            }
            settled.add(stepId)
            settledByDay.set(dayKey, settled)
          }),
        release: () =>
          Effect.sync(() => {
            activeByUser.get(streamKey)?.delete(requestId)
            const entries = inflightByDay.get(dayKey)
            if (!entries) {
              return
            }
            const prefix = `${requestId}:`
            for (const field of entries.keys()) {
              if (field.startsWith(prefix)) {
                entries.delete(field)
              }
            }
          }),
      }
    }),
  }

  return Context.makeUnsafe(new Map([[AiQuotaBackend.key, backend]]))
}

export const acquireAiStream = Effect.fnUntraced(function* (
  userId: string,
  timeoutMs: number,
  budget: number,
  estimatedTokens = 0,
  lane?: 'prediction',
): Effect.fn.Return<AiQuotaHandle, AppError, RedisService> {
  const override = yield* AiQuotaBackend
  if (override !== undefined) {
    return yield* override.acquire(userId, timeoutMs, budget, estimatedTokens, lane)
  }
  const redis = yield* RedisService
  const client = redis.rawClient
  if (!client) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'AI 配额服务需要可用的 Redis 客户端',
    })
  }
  const now = yield* Clock.currentTimeMillis
  const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
  const quotaKey = `ai:quota:${userId}:${day}`
  const inflightKey = `ai:inflight:${userId}:${day}`
  const settledKey = `ai:quota:settled:${userId}:${day}`
  // 预测共享每日用量和在途预留，独立限流，避免自动请求挤占用户发言名额。
  const streamKey = lane ? `${lane}:${userId}` : userId
  const activeKey = `ai:active:${streamKey}`
  const rateKey = `ai:rate:${streamKey}`
  const requestId = randomUUID()
  const ttl = timeoutMs + 5_000
  const safeBudget = sanitizeTokenCount(budget)
  const precheckReserve = safeBudget > 0 ? sanitizeTokenCount(estimatedTokens) : 0

  const acquireCode = yield* Effect.tryPromise({
    try: async () =>
      Number(
        await client.eval(
          ACQUIRE_STREAM,
          4,
          activeKey,
          rateKey,
          quotaKey,
          inflightKey,
          now,
          ttl,
          safeBudget,
          requestId,
          precheckReserve,
        ),
      ),
    catch: () => appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
  })
  if (acquireCode < 0) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: 'AI 每日配额计数已损坏，拒绝继续放行',
    })
  }
  if (acquireCode > 0) {
    return yield* appError('RATE_LIMITED', { retryAfterSeconds: acquireCode })
  }

  return {
    requestId,
    reserveStep: (stepNumber, estimatedInputTokens, maxOutputTokens) =>
      Effect.gen(function* () {
        const stepId = `${requestId}:${stepNumber}`
        const stepReserve =
          safeBudget > 0
            ? sanitizeTokenCount(estimatedInputTokens) + sanitizeTokenCount(maxOutputTokens)
            : 0
        const stepNow = yield* Clock.currentTimeMillis
        const reserveCode = yield* Effect.tryPromise({
          try: async () =>
            Number(
              await client.eval(
                RESERVE_STEP,
                3,
                quotaKey,
                inflightKey,
                settledKey,
                stepNow,
                ttl,
                safeBudget,
                requestId,
                stepId,
                stepReserve,
              ),
            ),
          catch: () =>
            appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
        })
        if (reserveCode < 0) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            why: 'AI 每日配额计数已损坏，拒绝继续放行',
          })
        }
        if (reserveCode > 0) {
          return yield* appError('RATE_LIMITED', { retryAfterSeconds: reserveCode })
        }
        return stepReserve
      }),
    settleStep: (stepNumber, actualTokens) =>
      Effect.gen(function* () {
        const stepId = `${requestId}:${stepNumber}`
        const settledTokens = safeBudget > 0 ? sanitizeTokenCount(actualTokens) : 0
        const settleCode = yield* Effect.tryPromise({
          try: async () =>
            Number(
              await client.eval(
                SETTLE_STEP,
                3,
                quotaKey,
                inflightKey,
                settledKey,
                stepId,
                settledTokens,
                requestId,
              ),
            ),
          catch: () =>
            appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
        })
        if (settleCode < 0) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            why: 'AI 每日配额计数已损坏，拒绝继续结算',
          })
        }
      }),
    release: () =>
      Effect.tryPromise({
        try: async () => {
          await client.eval(RELEASE_STREAM, 2, activeKey, inflightKey, requestId)
        },
        catch: () =>
          appError('INTERNAL_SERVER_ERROR', undefined, { message: 'AI 配额服务暂不可用' }),
      }),
  }
})
