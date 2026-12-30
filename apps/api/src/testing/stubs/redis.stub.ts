import { Clock, Effect, Layer } from 'effect'
import { MemoryAdapter, type RedisAdapter } from 'redlock-universal'

import {
  MAX_PURGE_KEYS,
  RedisService,
  formatBytesHuman,
  makeCommonRedisHelpers,
  registerRedisHealthIfAvailable,
  type RedisScannedKeyEntry,
} from '#infra/redis.layer'
import { appError } from '#shared/errors'

/** 内存对称 Stub Layer：驱动基于 Effect `Clock` 的过期 TTL 与 `redlock-universal` `MemoryAdapter`，零外部依赖即可单测 */
export function redisLayerStub(options?: { readonly lockAdapter?: RedisAdapter }) {
  return Layer.effect(
    RedisService,
    Effect.gen(function* () {
      const store = new Map<string, { value: string; expiresAtMs?: number }>()
      const pubsubChannels = new Map<string, Set<(message: string) => void>>()
      const lockAdapter = options?.lockAdapter ?? new MemoryAdapter()
      let keyspaceHits = 0
      let keyspaceMisses = 0

      const pruneExpired = Effect.fnUntraced(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        for (const [key, entry] of store.entries()) {
          if (entry.expiresAtMs !== undefined && nowMs >= entry.expiresAtMs) {
            store.delete(key)
          }
        }
        return nowMs
      })

      const getEntry = Effect.fnUntraced(function* (key: string) {
        const entry = store.get(key)
        if (!entry) {
          return undefined
        }
        if (entry.expiresAtMs !== undefined) {
          const nowMs = yield* Clock.currentTimeMillis
          if (nowMs >= entry.expiresAtMs) {
            store.delete(key)
            return undefined
          }
        }
        return entry
      })

      const ping = Effect.succeed('PONG')
      yield* registerRedisHealthIfAvailable(ping)

      return makeCommonRedisHelpers({
        get: (key) =>
          Effect.gen(function* () {
            const entry = yield* getEntry(key)
            if (entry) {
              keyspaceHits += 1
              return entry.value
            }
            keyspaceMisses += 1
            return null
          }),
        mget: (...keys) =>
          Effect.forEach(keys, (key) =>
            Effect.gen(function* () {
              const entry = yield* getEntry(key)
              if (entry) {
                keyspaceHits += 1
                return entry.value
              }
              keyspaceMisses += 1
              return null
            }),
          ),
        getDel: (key) =>
          Effect.gen(function* () {
            const entry = yield* getEntry(key)
            if (!entry) {
              keyspaceMisses += 1
              return null
            }
            keyspaceHits += 1
            store.delete(key)
            return entry.value
          }),
        set: (key, value, ttlSeconds) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis
            store.set(key, {
              value,
              ...(ttlSeconds !== undefined ? { expiresAtMs: nowMs + ttlSeconds * 1_000 } : {}),
            })
          }),
        fillCache: (key, expected, value, ttl) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const current = store.get(key)
            const valueBefore =
              current && (current.expiresAtMs === undefined || current.expiresAtMs > now)
                ? current.value
                : null
            if (valueBefore !== expected) {
              return false
            }
            store.set(key, { value, expiresAtMs: now + ttl * 1_000 })
            return true
          }),
        del: (...keys) =>
          Effect.sync(() => {
            let deleted = 0
            for (const key of keys) {
              if (store.delete(key)) {
                deleted += 1
              }
            }
            return deleted
          }),
        incr: (key) =>
          Effect.gen(function* () {
            const current = yield* getEntry(key)
            const nextVal = (current ? Number.parseInt(current.value, 10) || 0 : 0) + 1
            store.set(key, {
              value: String(nextVal),
              ...(current?.expiresAtMs !== undefined ? { expiresAtMs: current.expiresAtMs } : {}),
            })
            return nextVal
          }),
        incrWithExpire: (key, ttlSeconds) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis
            const current = yield* getEntry(key)
            const nextVal = (current ? Number.parseInt(current.value, 10) || 0 : 0) + 1
            store.set(key, { value: String(nextVal), expiresAtMs: nowMs + ttlSeconds * 1_000 })
            return nextVal
          }),
        ping,
        infoOverview: () =>
          Effect.gen(function* () {
            yield* pruneExpired()
            let usedMemoryBytes = 0
            for (const [key, entry] of store.entries()) {
              usedMemoryBytes +=
                Buffer.byteLength(key, 'utf8') + Buffer.byteLength(entry.value, 'utf8')
            }
            return {
              mode: 'stub' as const,
              connected: true,
              redisVersion: 'stub-memory',
              usedMemoryBytes,
              usedMemoryHuman: formatBytesHuman(usedMemoryBytes),
              totalKeys: store.size,
              keyspaceHits,
              keyspaceMisses,
            }
          }),
        scanKeys: (scanOptions) =>
          Effect.gen(function* () {
            const prefix = scanOptions.prefix
            if (prefix.length === 0) {
              return yield* appError('UNPROCESSABLE_ENTITY', {
                reason: '缓存键扫描必须指定非空受控命名空间前缀',
              })
            }
            const nowMs = yield* pruneExpired()
            const limit = Math.min(100, Math.max(1, scanOptions.limit ?? 30))
            const keywordLower = scanOptions.keyword?.trim().toLowerCase() ?? ''
            const rawOffset = Number.parseInt(scanOptions.cursor ?? '0', 10)
            const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0

            const matchedKeys = [...store.keys()]
              .filter((key) => {
                if (!key.startsWith(prefix)) {
                  return false
                }
                if (keywordLower.length > 0 && !key.toLowerCase().includes(keywordLower)) {
                  return false
                }
                return true
              })
              .toSorted((a, b) => a.localeCompare(b))

            const pageKeys = matchedKeys.slice(offset, offset + limit)
            const nextOffset = offset + pageKeys.length
            const hasMore = nextOffset < matchedKeys.length

            const items: RedisScannedKeyEntry[] = pageKeys.map((key) => {
              const entry = store.get(key)
              const ttlSeconds =
                entry?.expiresAtMs !== undefined
                  ? Math.max(0, Math.ceil((entry.expiresAtMs - nowMs) / 1_000))
                  : -1
              const sizeBytes = entry
                ? Buffer.byteLength(key, 'utf8') + Buffer.byteLength(entry.value, 'utf8')
                : null
              return {
                key,
                type: 'string',
                ttlSeconds,
                sizeBytes,
              }
            })

            return {
              items,
              nextCursor: hasMore ? String(nextOffset) : null,
              hasMore,
              scannedCount: matchedKeys.length,
            }
          }),
        unlinkByPrefix: (prefix, rawMaxKeys = 1_000) =>
          Effect.gen(function* () {
            if (prefix.trim().length === 0) {
              return yield* appError('UNPROCESSABLE_ENTITY', {
                reason: '按前缀清理缓存必须指定非空受控前缀，禁止全库清理',
              })
            }
            yield* pruneExpired()
            const maxKeys = Math.min(MAX_PURGE_KEYS, Math.max(1, Math.trunc(rawMaxKeys)))
            const matched = [...store.keys()].filter((key) => key.startsWith(prefix))
            const toDelete = matched.slice(0, maxKeys)
            let deletedCount = 0
            for (const key of toDelete) {
              if (store.delete(key)) {
                deletedCount += 1
              }
            }
            return {
              deletedCount,
              truncated: matched.length > maxKeys,
            }
          }),
        publish: (channel, message) =>
          Effect.gen(function* () {
            const listeners = pubsubChannels.get(channel)
            if (!listeners || listeners.size === 0) {
              return 0
            }
            const subscribers = Array.from(listeners)
            for (const listener of subscribers) {
              yield* Effect.try(() => listener(message)).pipe(
                Effect.catch(() => Effect.logWarning('Redis Pub/Sub 消息回调失败，已跳过本条消息')),
              )
            }
            return subscribers.length
          }),
        subscribeScoped: (channel, onMessage, onSubscribed) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const listeners = pubsubChannels.get(channel) ?? new Set<(message: string) => void>()
              listeners.add(onMessage)
              pubsubChannels.set(channel, listeners)
              onSubscribed?.()
              return () => {
                const current = pubsubChannels.get(channel)
                if (!current) {
                  return
                }
                current.delete(onMessage)
                if (current.size === 0) {
                  pubsubChannels.delete(channel)
                }
              }
            }),
            (unsubscribe) => Effect.sync(unsubscribe),
          ).pipe(Effect.asVoid),
        lockAdapter,
      })
    }),
  )
}
