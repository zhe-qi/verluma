import { AI_QUOTA_SCRIPTS } from '#infra/ai-quota'

/** 每个测试 Layer 独享配额数据。HTTP 夹具复用普通键，服务夹具保留基础 Redis 替身的键行为。 */
export function createQuotaScriptStub() {
  const strings = new Map<string, string>()
  const hashes = new Map<string, Map<string, string>>()
  const sets = new Map<string, Set<string>>()
  const zsets = new Map<string, Map<string, number>>()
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
        const used = Number(strings.get(quotaKey) ?? '0')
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
          return 1
        }
        active.set(String(reqId), now + ttl)
        zsets.set(activeKey, active)
        const rate = zsets.get(rateKey) ?? new Map<string, number>()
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
        if (sets.get(settledKey)?.has(String(stepId))) {
          return 0
        }
        const map = hashes.get(inflightKey) ?? new Map<string, string>()
        map.delete(`${reqId}:precheck`)
        hashes.set(inflightKey, map)
        if (budget > 0) {
          const used = Number(strings.get(quotaKey) ?? '0')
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
        hashes.get(inflightKey)?.delete(String(stepId))
        hashes.get(inflightKey)?.delete(`${reqId}:precheck`)
        if (Number(actual) > 0) {
          strings.set(quotaKey, String(Number(strings.get(quotaKey) ?? '0') + Number(actual)))
        }
        settled.add(String(stepId))
        sets.set(settledKey, settled)
        return 0
      }
      if (script === AI_QUOTA_SCRIPTS.RELEASE_STREAM) {
        const [activeKey, inflightKey, reqId] = args as [string, string, string]
        zsets.get(activeKey)?.delete(String(reqId))
        const map = hashes.get(inflightKey)
        if (map) {
          for (const field of map.keys()) {
            if (field.startsWith(`${reqId}:`)) {
              map.delete(field)
            }
          }
        }
        return 0
      }
      return 0
    },
  }
  return { client, strings }
}
