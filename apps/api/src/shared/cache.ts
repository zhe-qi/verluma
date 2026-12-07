import { Effect, type Exit, Option } from 'effect'
import { type z } from 'zod'

import { CurrentTx } from '#infra/db.layer'
import { RedisService, type CacheJsonOptions } from '#infra/redis.layer'

const MAX_INFLIGHT_SINGLEFLIGHT_KEYS = 1024
const inFlightCacheLoads = new Map<string, Promise<Exit.Exit<unknown, unknown> | undefined>>()

/** 为 TTL 添加 ±10% 随机抖动，避免大批量键同秒失效引发缓存雪崩。 */
export function applyTtlJitter(ttlSeconds: number, randomValue = Math.random()): number {
  if (ttlSeconds <= 1) {
    return ttlSeconds
  }
  const factor = 0.9 + randomValue * 0.2
  return Math.max(1, Math.round(ttlSeconds * factor))
}

function withJitteredOptions(options: CacheJsonOptions): CacheJsonOptions {
  return {
    ttlSeconds: applyTtlJitter(options.ttlSeconds),
    ...(options.nullTtlSeconds !== undefined
      ? { nullTtlSeconds: applyTtlJitter(options.nullTtlSeconds) }
      : {}),
  }
}

/**
 * 业务只读 JSON 缓存读取助手：
 * - 未注入 `RedisService`（如纯单测）时直接回源，不破坏已有测试依赖边界；
 * - 注入 `RedisService` 时通过 `getOrSetJson` 读写（含空值防穿透、TTL 随机抖动与 Zod 校验），
 *   并在 Redis 异常时降级回源；
 * - 非事务上下文中开启进程内 Singleflight（同 key 并发未命中仅回源一次），
 *   事务内跳过合并以遵守 `CurrentTx` 单 Fiber 隔离约束。
 */
export const cachedJson = <T, E, R>(
  key: string,
  schema: z.ZodType<T>,
  options: CacheJsonOptions,
  loader: Effect.Effect<T | null, E, R>,
): Effect.Effect<T | null, E, R> =>
  Effect.gen(function* () {
    const maybeRedis = yield* Effect.serviceOption(RedisService)
    if (Option.isNone(maybeRedis)) {
      return yield* loader
    }
    const redis = maybeRedis.value
    const jitteredOptions = withJitteredOptions(options)

    const execute = () =>
      Effect.gen(function* () {
        let exit: Exit.Exit<T | null, E> | undefined
        const runLoaderOnce = Effect.gen(function* () {
          if (exit !== undefined) {
            return yield* exit
          }
          const nextExit = yield* Effect.exit(loader)
          exit = nextExit
          return yield* nextExit
        })
        return yield* redis
          .getOrSetJson(key, schema, jitteredOptions, runLoaderOnce)
          .pipe(Effect.catch(() => runLoaderOnce))
      })

    const activeTx = yield* CurrentTx
    if (activeTx !== undefined) {
      return yield* execute()
    }

    const existing = inFlightCacheLoads.get(key)
    if (existing) {
      const sharedExit = yield* Effect.promise(() => existing)
      if (sharedExit !== undefined) {
        return yield* sharedExit as Exit.Exit<T | null, E>
      }
      return yield* execute()
    }

    if (inFlightCacheLoads.size >= MAX_INFLIGHT_SINGLEFLIGHT_KEYS) {
      return yield* execute()
    }

    const deferred = Promise.withResolvers<Exit.Exit<unknown, unknown> | undefined>()
    inFlightCacheLoads.set(key, deferred.promise)

    let settled = false
    const ownExit = yield* Effect.exit(execute()).pipe(
      Effect.tap((resultExit) =>
        Effect.sync(() => {
          settled = true
          if (inFlightCacheLoads.get(key) === deferred.promise) {
            inFlightCacheLoads.delete(key)
          }
          deferred.resolve(resultExit)
        }),
      ),
      Effect.onExit(() =>
        Effect.sync(() => {
          if (!settled) {
            if (inFlightCacheLoads.get(key) === deferred.promise) {
              inFlightCacheLoads.delete(key)
            }
            deferred.resolve(undefined)
          }
        }),
      ),
    )
    return yield* ownExit
  })

/** 批量删除指定缓存键（未注入 Redis 或删除失败时静默降级，避免阻塞提交后清理）。 */
export const invalidateCacheKeys = Effect.fnUntraced(function* (...keys: readonly string[]) {
  if (keys.length === 0) {
    return
  }
  const maybeRedis = yield* Effect.serviceOption(RedisService)
  if (Option.isSome(maybeRedis)) {
    yield* maybeRedis.value.del(...keys).pipe(Effect.ignore)
  }
})

/** 按受控前缀异步清理缓存键（未注入 Redis 或清理失败时静默降级）。 */
export const invalidateCachePrefix = Effect.fnUntraced(function* (prefix: string) {
  const maybeRedis = yield* Effect.serviceOption(RedisService)
  if (Option.isSome(maybeRedis)) {
    yield* maybeRedis.value.unlinkByPrefix(prefix).pipe(Effect.ignore)
  }
})

export const NOTIFICATIONS_UNREAD_CACHE_PREFIX = 'cache:notifications:unread:'

export function unreadSummaryCacheKey(userId: string): string {
  return `${NOTIFICATIONS_UNREAD_CACHE_PREFIX}${userId}`
}
