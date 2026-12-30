import { randomUUID } from 'node:crypto'

import { Effect, Exit, Option } from 'effect'
import { type z } from 'zod'

import { CurrentTx } from '#infra/db.layer'
import { RedisService, type CacheJsonOptions } from '#infra/redis.layer'

const MAX_INFLIGHT_SINGLEFLIGHT_KEYS = 1024
type SharedResult = Exit.Exit<unknown, unknown> | undefined
interface InFlightLoad {
  readonly variant?: string
  readonly result: Promise<SharedResult>
}
const loadsByRedis = new WeakMap<RedisService['Service'], Map<string, InFlightLoad>>()
// 不同运行时不共享结果，但仍共用整个进程的在途键额度。
let inFlightKeyCount = 0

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
 *   事务内直接回源，避免读到旧值或把未提交结果写入共享缓存。
 */
export const cachedJson = <T, E, R>(
  key: string,
  schema: z.ZodType<T>,
  options: CacheJsonOptions & { readonly variant?: string },
  loader: Effect.Effect<T | null, E, R>,
): Effect.Effect<T | null, E, R> =>
  Effect.gen(function* () {
    if (yield* CurrentTx) {
      return yield* loader
    }
    const maybeRedis = yield* Effect.serviceOption(RedisService)
    if (Option.isNone(maybeRedis)) {
      return yield* loader
    }
    const redis = maybeRedis.value
    let leaseLost = false
    const execute = (canStore: () => boolean) =>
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
          .getOrSetJson(
            key,
            schema,
            {
              ...withJitteredOptions(options),
              canStore,
              onLeaseLost: () => {
                leaseLost = true
              },
            },
            runLoaderOnce,
          )
          .pipe(Effect.catch(() => runLoaderOnce))
      })

    const inFlightCacheLoads = loadsByRedis.getOrInsertComputed(redis, () => new Map())
    // 首请求被中断时，等待者重新竞争同一个键，避免全部绕开合并并发回源。
    for (;;) {
      const existing = inFlightCacheLoads.get(key)
      if (!existing || existing.variant !== options.variant) {
        break
      }
      const sharedExit = yield* Effect.promise(() => existing.result)
      if (sharedExit !== undefined) {
        return yield* sharedExit as Exit.Exit<T | null, E>
      }
    }

    if (inFlightKeyCount >= MAX_INFLIGHT_SINGLEFLIGHT_KEYS) {
      // 未登记的回源无法追踪失效，仍可命中已有缓存，但不回填。
      return yield* execute(() => false)
    }

    const deferred = Promise.withResolvers<SharedResult>()
    inFlightCacheLoads.set(key, { variant: options.variant, result: deferred.promise })
    inFlightKeyCount += 1

    const current = () => inFlightCacheLoads.get(key)?.result === deferred.promise
    return yield* execute(current).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (current()) {
            inFlightCacheLoads.delete(key)
          }
          inFlightKeyCount -= 1
          deferred.resolve(leaseLost || Exit.hasInterrupts(exit) ? undefined : exit)
        }),
      ),
    )
  })

/** 批量删除指定缓存键（未注入 Redis 或删除失败时静默降级，避免阻塞提交后清理）。 */
export const invalidateCacheKeys = Effect.fnUntraced(function* (...keys: readonly string[]) {
  if (keys.length === 0) {
    return
  }
  const maybeRedis = yield* Effect.serviceOption(RedisService)
  if (Option.isSome(maybeRedis)) {
    // 先摘除在途读取，再发删除命令，避免旧值在删除期间或之后写回。
    const loads = loadsByRedis.get(maybeRedis.value)
    for (const key of keys) {
      loads?.delete(key)
    }
    // 忽略原因：可选缓存失效失败不回滚已提交写入，旧值由有效期淘汰。
    yield* maybeRedis.value.del(...keys).pipe(Effect.ignore)
  }
})

/** 按受控前缀异步清理缓存键（未注入 Redis 或清理失败时静默降级）。 */
export const invalidateCachePrefix = Effect.fnUntraced(function* (prefix: string) {
  const maybeRedis = yield* Effect.serviceOption(RedisService)
  if (Option.isSome(maybeRedis)) {
    const loads = loadsByRedis.get(maybeRedis.value)
    if (loads) {
      for (const key of loads.keys()) {
        if (key.startsWith(prefix)) {
          loads.delete(key)
        }
      }
    }
    // 忽略原因：可选缓存失效失败不回滚已提交写入，旧值由有效期淘汰。
    yield* maybeRedis.value.unlinkByPrefix(prefix).pipe(Effect.ignore)
  }
})

const NOTICE_VERSION_KEY = 'cache:notifications:notice-version'

/** 版本键被淘汰时生成全新值，防止旧汇总重新命中。事务内和共享状态不可用时直接查库。 */
export const readNoticeVersion = Effect.gen(function* () {
  if (yield* CurrentTx) {
    return null
  }
  const redis = Option.getOrUndefined(yield* Effect.serviceOption(RedisService))
  if (!redis) {
    return null
  }
  const current = yield* redis.get(NOTICE_VERSION_KEY)
  if (current) {
    return current
  }
  const version = randomUUID()
  yield* redis.set(NOTICE_VERSION_KEY, version)
  return version
}).pipe(Effect.catch(() => Effect.succeed(null)))

export const invalidateNoticeSummaries = Effect.gen(function* () {
  const redis = Option.getOrUndefined(yield* Effect.serviceOption(RedisService))
  if (redis) {
    // 写入失败时尝试删除，下一次读取会创建新版本。两者都失败则由提交后钩子记录。
    yield* redis
      .set(NOTICE_VERSION_KEY, randomUUID())
      .pipe(Effect.catch(() => redis.del(NOTICE_VERSION_KEY)))
  }
})

export function unreadSummaryCacheKey(userId: string): string {
  return `cache:notifications:unread:${userId}`
}
