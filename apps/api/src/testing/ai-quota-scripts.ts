import { Effect, Layer } from 'effect'

import { AI_QUOTA_SCRIPTS } from '#infra/ai/quota'
import { RedisService, type RedisServiceShape } from '#infra/redis.layer'

import { redisLayerStub } from './stubs/redis.stub.ts'

interface QuotaStubOptions {
  readonly failEvalOnSettle?: boolean
  readonly loseFirstSettlement?: boolean
}

/** 每个测试 Layer 独享配额数据。只模拟 AI 用到的 Lua 脚本，真实 Redis 套件另验脚本本身。 */
function createQuotaScriptStub(options?: QuotaStubOptions) {
  let lost = false
  const strings = new Map<string, string>()
  const hashes = new Map<string, Map<string, string>>()
  const sets = new Map<string, Set<string>>()
  const zsets = new Map<string, Map<string, number>>()
  const validateUsed = (key: string) => {
    const raw = strings.get(key) ?? '0'
    return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : -1
  }
  const prune = (inflightKey: string, now: number) => {
    const map = hashes.get(inflightKey)
    if (!map) {
      return 0
    }
    let sum = 0
    for (const [field, val] of map.entries()) {
      const match = /^(\d+):(\d+)$/.exec(val)
      if (!match || Number(match[2]) <= now) {
        map.delete(field)
      } else {
        sum += Number(match[1])
      }
    }
    return sum
  }
  const client = {
    eval: async (script: string, _numKeys: number, ...args: Array<string | number>) => {
      if (script === AI_QUOTA_SCRIPTS.ACQUIRE_STREAM) {
        const [activeKey, rateKey, quotaKey, inflightKey, rawNow, rawTtl, rawBudget, reqId, pre] =
          args as [string, string, string, string, number, number, number, string, number]
        const now = Number(rawNow)
        const ttl = Number(rawTtl)
        const budget = Number(rawBudget)
        const used = validateUsed(quotaKey)
        if (used < 0) {
          return -1
        }
        if (budget > 0 && used + prune(inflightKey, now) + (Number(pre) || 0) > budget) {
          return 86_400
        }
        const active = zsets.get(activeKey) ?? new Map<string, number>()
        for (const [id, score] of active.entries()) {
          if (score <= now) {
            active.delete(id)
          }
        }
        if (active.size >= 2) {
          return Math.max(1, Math.ceil((Math.min(...active.values()) - now) / 1_000))
        }
        const rate = zsets.get(rateKey) ?? new Map<string, number>()
        for (const [id, score] of rate) {
          if (score <= now - 60_000) {
            rate.delete(id)
          }
        }
        if (rate.size >= 20) {
          return Math.max(1, Math.ceil((Math.min(...rate.values()) + 60_000 - now) / 1_000))
        }
        active.set(String(reqId), now + ttl)
        zsets.set(activeKey, active)
        rate.set(String(reqId), now)
        zsets.set(rateKey, rate)
        if (budget > 0 && Number(pre) > 0) {
          const map = hashes.get(inflightKey) ?? new Map<string, string>()
          map.set(`${reqId}:precheck`, `${Number(pre)}:${now + ttl}`)
          hashes.set(inflightKey, map)
        }
        return 0
      }
      if (script === AI_QUOTA_SCRIPTS.RESERVE_STEP) {
        const [quotaKey, inflightKey, settledKey, rawNow, rawTtl, rawBudget, reqId, stepId, res] =
          args as [string, string, string, number, number, number, string, string, number]
        const now = Number(rawNow)
        const budget = Number(rawBudget)
        const used = validateUsed(quotaKey)
        if (used < 0) {
          return -1
        }
        const map = hashes.get(inflightKey) ?? new Map<string, string>()
        if (sets.get(settledKey)?.has(stepId) || map.has(stepId)) {
          return 0
        }
        map.delete(`${reqId}:precheck`)
        hashes.set(inflightKey, map)
        if (budget > 0) {
          if (used + prune(inflightKey, now) + (Number(res) || 0) > budget) {
            return 86_400
          }
          if (Number(res) > 0) {
            map.set(String(stepId), `${Number(res)}:${now + Number(rawTtl)}`)
          }
        }
        return 0
      }
      if (script === AI_QUOTA_SCRIPTS.SETTLE_STEP) {
        if (options?.failEvalOnSettle) {
          throw new Error('模拟 Redis 结算失败')
        }
        const [quotaKey, inflightKey, settledKey, stepId, actual, reqId] = args as [
          string,
          string,
          string,
          string,
          number,
          string,
        ]
        const settled = sets.get(settledKey) ?? new Set<string>()
        if (settled.has(String(stepId))) {
          return 0
        }
        const used = validateUsed(quotaKey)
        if (used < 0) {
          return -1
        }
        hashes.get(inflightKey)?.delete(String(stepId))
        hashes.get(inflightKey)?.delete(`${reqId}:precheck`)
        if (Number(actual) > 0) {
          strings.set(quotaKey, String(used + Number(actual)))
        }
        settled.add(String(stepId))
        sets.set(settledKey, settled)
        if (options?.loseFirstSettlement && !lost) {
          lost = true
          throw new Error('模拟结算响应丢失')
        }
        return 0
      }
      if (script === AI_QUOTA_SCRIPTS.RELEASE_STREAM) {
        const [activeKey, inflightKey, reqId, pending] = args as [string, string, string, number]
        zsets.get(activeKey)?.delete(String(reqId))
        const map = hashes.get(inflightKey)
        if (map) {
          for (const field of map.keys()) {
            if (field === `${reqId}:precheck` || (!pending && field.startsWith(`${reqId}:`))) {
              map.delete(field)
            }
          }
        }
        return 0
      }
      throw new Error('未实现的 Redis 配额脚本')
    },
  }
  return { client, strings }
}

export function createQuotaStubRedisLayer(options?: QuotaStubOptions) {
  return Layer.effect(
    RedisService,
    Effect.gen(function* () {
      const base = yield* RedisService.pipe(Effect.provide(redisLayerStub()))
      const { client, strings } = createQuotaScriptStub(options)
      // 仅配额计数与脚本共用键空间，会话、缓存和限流仍沿用带 TTL 的通用替身。
      return {
        ...base,
        get: (key) =>
          key.startsWith('ai:quota:') ? Effect.sync(() => strings.get(key) ?? null) : base.get(key),
        set: (key, value, ttlSeconds) =>
          key.startsWith('ai:quota:')
            ? Effect.sync(() => {
                strings.set(key, value)
              })
            : base.set(key, value, ttlSeconds),
        rawClient: client as never,
      } satisfies RedisServiceShape
    }),
  )
}
