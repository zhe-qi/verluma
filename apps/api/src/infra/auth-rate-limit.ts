import { type BetterAuthOptions } from 'better-auth'
import { Effect } from 'effect'

import { CapacityUnavailable } from '#shared/errors'

import { type RedisServiceShape } from './redis.layer.ts'

// 沿用原认证计数键和每次请求刷新窗口的语义。两种共享后端都在一次原子操作内递增并设置到期时间。
export function makeAuthRateLimitStorage(state: Pick<RedisServiceShape, 'incrWithExpire'>) {
  return {
    async consume(key, rule) {
      const ttl = Math.max(1, Math.ceil(rule.window))
      const result = await Effect.runPromise(
        Effect.result(state.incrWithExpire(`ratelimit:auth:${key}`, ttl)),
      )
      if (
        result._tag === 'Failure' ||
        !Number.isSafeInteger(result.success) ||
        result.success < 1
      ) {
        throw new CapacityUnavailable({ message: '认证限流服务暂不可用，请稍后重试' })
      }
      const count = result.success
      return count <= rule.max
        ? { allowed: true, retryAfter: null }
        : { allowed: false, retryAfter: ttl }
    },
  } satisfies NonNullable<BetterAuthOptions['rateLimit']>['customStorage']
}
