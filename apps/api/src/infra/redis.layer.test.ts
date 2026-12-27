import { createServer, type Socket } from 'node:net'

import { assert, describe, it } from '@effect/vitest'
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { LockAcquisitionError, MemoryAdapter, type RedisAdapter } from 'redlock-universal'
import { vi } from 'vitest'
import { z } from 'zod'

import { CurrentTx } from '#infra/db.layer'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import { redisLayerStub } from '#testing/stubs/index'

import {
  buildPrincipalCacheKey,
  isLockContentionError,
  NULL_CACHE_VALUE,
  RedisService,
  resolveCacheServerVersion,
} from './redis.layer.ts'

function encodeRespBulkString(value: string): string {
  return `$${Buffer.byteLength(value, 'utf8')}\r\n${value}\r\n`
}

function encodeRespArray(items: ReadonlyArray<string | number>): string {
  const encoded = items
    .map((item) => (typeof item === 'number' ? `:${item}\r\n` : encodeRespBulkString(item)))
    .join('')
  return `*${items.length}\r\n${encoded}`
}

/** 从 RESP 请求缓冲中尽量解析完整的命令数组（支持测试用 Pub/Sub 握手与退订） */
function drainRespCommands(buffer: string): {
  readonly commands: string[][]
  readonly rest: string
} {
  const commands: string[][] = []
  let offset = 0

  while (offset < buffer.length) {
    if (buffer[offset] !== '*') {
      const lineEnd = buffer.indexOf('\r\n', offset)
      if (lineEnd === -1) {
        break
      }
      const line = buffer.slice(offset, lineEnd).trim()
      if (line.length > 0) {
        commands.push(line.split(/\s+/))
      }
      offset = lineEnd + 2
      continue
    }

    const headerEnd = buffer.indexOf('\r\n', offset)
    if (headerEnd === -1) {
      break
    }
    const argCount = Number.parseInt(buffer.slice(offset + 1, headerEnd), 10)
    if (!Number.isFinite(argCount) || argCount < 0) {
      break
    }

    let cursor = headerEnd + 2
    const args: string[] = []
    let incomplete = false

    for (let i = 0; i < argCount; i += 1) {
      if (cursor >= buffer.length || buffer[cursor] !== '$') {
        incomplete = true
        break
      }
      const lenEnd = buffer.indexOf('\r\n', cursor)
      if (lenEnd === -1) {
        incomplete = true
        break
      }
      const byteLen = Number.parseInt(buffer.slice(cursor + 1, lenEnd), 10)
      const bodyStart = lenEnd + 2
      const bodyEnd = bodyStart + byteLen
      if (bodyEnd + 2 > buffer.length) {
        incomplete = true
        break
      }
      args.push(buffer.slice(bodyStart, bodyEnd))
      cursor = bodyEnd + 2
    }

    if (incomplete) {
      break
    }

    commands.push(args)
    offset = cursor
  }

  return { commands, rest: buffer.slice(offset) }
}

interface FakeRespPubSubServer {
  readonly port: number
  readonly setAccepting: (accepting: boolean) => void
  readonly getSubscribeCount: () => number
  readonly getUnsubscribeCount: () => number
  readonly getActiveSocketCount: () => number
  readonly publishToSubscribers: (channel: string, payload: string) => void
  readonly dropSubscribers: () => void
  readonly close: () => Promise<void>
}

async function createFakeRespPubSubServer(
  initialAccepting: boolean,
  options?: { readonly firstMessage?: string; readonly ignoreFirstSubscribe?: boolean },
): Promise<FakeRespPubSubServer> {
  let accepting = initialAccepting
  let subscribeCount = 0
  let unsubscribeCount = 0
  const allSockets = new Set<Socket>()
  const subscriberSockets = new Map<Socket, Set<string>>()

  const server = createServer((socket) => {
    allSockets.add(socket)
    socket.on('close', () => {
      allSockets.delete(socket)
      subscriberSockets.delete(socket)
    })
    socket.on('error', () => {
      allSockets.delete(socket)
      subscriberSockets.delete(socket)
    })

    if (!accepting) {
      socket.destroy()
      return
    }

    let recvBuffer = ''
    socket.on('data', (chunk) => {
      recvBuffer += chunk.toString('utf8')
      const { commands, rest } = drainRespCommands(recvBuffer)
      recvBuffer = rest

      for (const args of commands) {
        const cmd = (args[0] ?? '').toUpperCase()
        if (cmd === 'HELLO') {
          socket.write('-ERR unknown command HELLO\r\n')
        } else if (cmd === 'INFO') {
          socket.write(encodeRespBulkString('loading:0\r\n'))
        } else if (cmd === 'PING') {
          socket.write('+PONG\r\n')
        } else if (cmd === 'SUBSCRIBE') {
          const channels = args.slice(1)
          const set = subscriberSockets.get(socket) ?? new Set<string>()
          for (const ch of channels) {
            set.add(ch)
            subscribeCount += 1
            if (options?.ignoreFirstSubscribe && subscribeCount === 1) {
              continue
            }
            const firstMessage = options?.firstMessage
            const ack = encodeRespArray(['subscribe', ch, set.size])
            socket.write(
              firstMessage === undefined
                ? ack
                : ack + encodeRespArray(['message', ch, firstMessage]),
            )
          }
          subscriberSockets.set(socket, set)
        } else if (cmd === 'UNSUBSCRIBE') {
          const set = subscriberSockets.get(socket)
          const targets = args.length > 1 ? args.slice(1) : [...(set ?? [])]
          for (const ch of targets) {
            set?.delete(ch)
            unsubscribeCount += 1
            socket.write(encodeRespArray(['unsubscribe', ch, set?.size ?? 0]))
          }
        } else if (cmd === 'QUIT') {
          socket.write('+OK\r\n')
          socket.end()
        } else {
          socket.write('+OK\r\n')
        }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('Fake RESP server 未返回监听地址')
  }

  return {
    port: address.port,
    setAccepting: (next) => {
      accepting = next
    },
    getSubscribeCount: () => subscribeCount,
    getUnsubscribeCount: () => unsubscribeCount,
    getActiveSocketCount: () => allSockets.size,
    publishToSubscribers: (channel, payload) => {
      const frame = encodeRespArray(['message', channel, payload])
      for (const [sock, channels] of subscriberSockets.entries()) {
        if (channels.has(channel) && !sock.destroyed) {
          sock.write(frame)
        }
      }
    },
    dropSubscribers: () => {
      for (const sock of Array.from(allSockets)) {
        sock.destroy()
      }
    },
    close: async () => {
      for (const sock of Array.from(allSockets)) {
        sock.destroy()
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error(`等待条件成立超时（>${timeoutMs}ms）`)
    }
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

describe('infra/redis.layer（空值防穿透、鉴权版本号失效与 redlock-universal 分布式锁）', () => {
  it.effect('getOrSetJson 缓存 NULL_CACHE_VALUE 防穿透，并在 TestClock 过期后重新回源', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      let dbLoads = 0

      const loadMissing = Effect.sync(() => {
        dbLoads += 1
        return null as { readonly id: string } | null
      })

      const cachedSchema = z.object({ id: z.string() })
      const first = yield* redis.getOrSetJson(
        'dict:missing',
        cachedSchema,
        { ttlSeconds: 300, nullTtlSeconds: 30 },
        loadMissing,
      )
      assert.isNull(first)
      assert.strictEqual(dbLoads, 1)
      assert.strictEqual(yield* redis.get('dict:missing'), NULL_CACHE_VALUE)

      // 30s 内再次查询命中空值缓存，不回源数据库
      const second = yield* redis.getOrSetJson(
        'dict:missing',
        cachedSchema,
        { ttlSeconds: 300, nullTtlSeconds: 30 },
        loadMissing,
      )
      assert.isNull(second)
      assert.strictEqual(dbLoads, 1)

      // 推进 31s 后空值缓存失效，重新回源
      yield* TestClock.adjust(31_000)
      const third = yield* redis.getOrSetJson(
        'dict:missing',
        cachedSchema,
        { ttlSeconds: 300, nullTtlSeconds: 30 },
        loadMissing,
      )
      assert.isNull(third)
      assert.strictEqual(dbLoads, 2)
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('authz:ver 版本号支持全局与作用域维度单调递增失效', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService

      assert.strictEqual(yield* redis.getAuthzVersion(), 0)
      assert.strictEqual(yield* redis.bumpAuthzVersion(), 1)
      assert.strictEqual(yield* redis.bumpAuthzVersion(), 2)
      assert.strictEqual(yield* redis.getAuthzVersion(), 2)

      assert.strictEqual(yield* redis.getAuthzVersion('tenant-1'), 0)
      assert.strictEqual(yield* redis.bumpAuthzVersion('tenant-1'), 1)
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('同一用户的鉴权版本和权限主体缓存按作用域隔离', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const userId = 'u-1'
      const tenantA = 'tenant-a'
      const tenantB = 'tenant-b'
      const cacheA = { key: buildPrincipalCacheKey(0, userId, 0, tenantA), raw: '{"tenant":"a"}' }
      const cacheB = { key: buildPrincipalCacheKey(0, userId, 0, tenantB), raw: '{"tenant":"b"}' }
      yield* redis.set(cacheA.key, cacheA.raw)
      yield* redis.set(cacheB.key, cacheB.raw)

      assert.deepStrictEqual(yield* redis.getPrincipalCache(userId, tenantA), cacheA)
      assert.deepStrictEqual(yield* redis.getPrincipalCache(userId, tenantB), cacheB)

      assert.strictEqual(yield* redis.bumpUserAuthzVersion(userId, tenantA), 1)
      const refreshedCacheA = {
        key: buildPrincipalCacheKey(0, userId, 1, tenantA),
        raw: cacheA.raw,
      }
      assert.deepStrictEqual(yield* redis.getPrincipalCache(userId, tenantA), {
        key: refreshedCacheA.key,
        raw: null,
      })
      assert.deepStrictEqual(yield* redis.getPrincipalCache(userId, tenantB), cacheB)
      yield* redis.set(refreshedCacheA.key, refreshedCacheA.raw)

      assert.strictEqual(yield* redis.bumpAuthzVersion(tenantA), 1)
      assert.strictEqual(yield* redis.getAuthzVersion(tenantA), 1)
      assert.strictEqual(yield* redis.getAuthzVersion(tenantB), 0)
      assert.strictEqual(yield* redis.getAuthzVersion(), 0)
      assert.deepStrictEqual(yield* redis.getPrincipalCache(userId, tenantA), {
        key: buildPrincipalCacheKey(1, userId, 1, tenantA),
        raw: null,
      })
      assert.deepStrictEqual(yield* redis.getPrincipalCache(userId, tenantB), cacheB)
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('incrWithExpire 原子自增并每次刷新 TTL，过期后从 1 重新计数', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService

      assert.strictEqual(yield* redis.incrWithExpire('login:fail:probe', 60), 1)
      assert.strictEqual(yield* redis.incrWithExpire('login:fail:probe', 60), 2)
      assert.strictEqual(yield* redis.get('login:fail:probe'), '2')

      // 两次自增均在同一时刻发生，TTL 从第 2 次调用起算 60s
      yield* TestClock.adjust(59_000)
      assert.strictEqual(yield* redis.get('login:fail:probe'), '2')
      yield* TestClock.adjust(2_000)
      assert.isNull(yield* redis.get('login:fail:probe'))

      // 过期后重新从 1 开始，不会残留旧计数
      assert.strictEqual(yield* redis.incrWithExpire('login:fail:probe', 60), 1)
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('getPrincipalCache 联动全局/单用户双版本号并在脏版本号时安全回落为 0', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService

      // 1. 初始状态 v0:u0
      const initialKey = buildPrincipalCacheKey(0, 'u-1', 0)
      yield* redis.set(initialKey, '{"id":"u-1","v":0}', 300)
      assert.deepStrictEqual(yield* redis.getPrincipalCache('u-1'), {
        key: initialKey,
        raw: '{"id":"u-1","v":0}',
      })

      // 2. 仅递增 u-1 单用户版本号：u-1 切至 v0:u1，其他用户 u-2 仍保持 v0:u0
      const u2Key = buildPrincipalCacheKey(0, 'u-2', 0)
      yield* redis.set(u2Key, '{"id":"u-2","v":0}', 300)
      assert.strictEqual(yield* redis.bumpUserAuthzVersion('u-1'), 1)
      assert.deepStrictEqual(yield* redis.getPrincipalCache('u-1'), {
        key: buildPrincipalCacheKey(0, 'u-1', 1),
        raw: null,
      })
      assert.deepStrictEqual(yield* redis.getPrincipalCache('u-2'), {
        key: u2Key,
        raw: '{"id":"u-2","v":0}',
      })

      // 3. 全局递增 authz:ver：全部用户切至 v1
      assert.strictEqual(yield* redis.bumpAuthzVersion(), 1)
      assert.deepStrictEqual(yield* redis.getPrincipalCache('u-1'), {
        key: buildPrincipalCacheKey(1, 'u-1', 1),
        raw: null,
      })
      assert.deepStrictEqual(yield* redis.getPrincipalCache('u-2'), {
        key: buildPrincipalCacheKey(1, 'u-2', 0),
        raw: null,
      })

      // 4. 非数字脏版本号自动按 0 兜底，不抛异常
      yield* redis.set('authz:ver', 'corrupted')
      yield* redis.set('authz:uver:u-3', 'NaN-dirty')
      assert.deepStrictEqual(yield* redis.getPrincipalCache('u-3'), {
        key: buildPrincipalCacheKey(0, 'u-3', 0),
        raw: null,
      })
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('withLock 绑定 Effect Scope 互斥抢锁并在退出/失败后自动释放', () =>
    Effect.gen(function* () {
      const redis = yield* RedisService
      const acquiredGate = yield* Deferred.make<void>()
      const releaseGate = yield* Deferred.make<void>()

      // 持有者 1 抢占锁并保持不释放
      const holderFiber = yield* Effect.forkChild(
        redis.withLock(
          'order:1001',
          { ttlMs: 5_000, retryAttempts: 0 },
          Effect.gen(function* () {
            yield* Deferred.succeed(acquiredGate, undefined)
            yield* Deferred.await(releaseGate)
            return 'holder-ok'
          }),
        ),
      )

      yield* Deferred.await(acquiredGate)

      // 持有者 2 在锁被占用期间抢锁必须返回 409 CONFLICT
      const contenderExit = yield* Effect.exit(
        redis.withLock('order:1001', { ttlMs: 5_000, retryAttempts: 0 }, Effect.succeed('nope')),
      )
      if (Exit.isSuccess(contenderExit)) {
        throw new Error('期望抢锁失败，但实际抢锁成功')
      }
      const err = Cause.squash(contenderExit.cause) as { code: string; status: number }
      assert.strictEqual(err.code, 'CONFLICT')
      assert.strictEqual(err.status, 409)

      // 持有者 1 退出后 Scope 自动释放锁，后续请求立刻抢锁成功
      yield* Deferred.succeed(releaseGate, undefined)
      assert.strictEqual(yield* Fiber.join(holderFiber), 'holder-ok')

      const afterRelease = yield* redis.withLock(
        'order:1001',
        { ttlMs: 5_000, retryAttempts: 0 },
        Effect.succeed('reacquired'),
      )
      assert.strictEqual(afterRelease, 'reacquired')
    }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('Pub/Sub 支撑跨实例 SseHubService 扇出事件与强踢连接，且发送端不重复投递', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const redis = yield* RedisService
        const sharedRedisLayer = Layer.succeed(RedisService, redis)

        const scopeA = yield* Scope.make()
        const scopeB = yield* Scope.make()
        const ctxA = yield* Layer.buildWithScope(
          SseHubService.layer().pipe(Layer.provide(sharedRedisLayer)),
          scopeA,
        )
        const candidates: string[][] = []
        const ctxB = yield* Layer.buildWithScope(
          SseHubService.layer({
            filterNoticeRecipients: (_audience, ids) => {
              candidates.push([...ids])
              return Effect.succeed(ids.filter((id) => id === 'remote-member'))
            },
          }).pipe(Layer.provide(sharedRedisLayer)),
          scopeB,
        )
        const hubA = Context.get(ctxA, SseHubService)
        const hubB = Context.get(ctxB, SseHubService)

        const receivedA: SseEventMessage[] = []
        const receivedB: SseEventMessage[] = []
        let disconnectedB = 0

        const unsubA = hubA.subscribe('u-1', (msg) => {
          receivedA.push(msg)
        })
        const unsubB = hubB.subscribe(
          'u-1',
          (msg) => {
            receivedB.push(msg)
          },
          {
            sessionId: 'sess-b',
            onDisconnect: () => {
              disconnectedB += 1
            },
          },
        )

        // 实例 A（如 worker）发布事件 -> A 自身仅收 1 次，远端实例 B（如 api）同步收到 1 次
        yield* hubA.publish('u-1', { event: 'export.completed', data: { jobId: 'job-1' } })
        assert.strictEqual(receivedA.length, 1)
        assert.strictEqual(receivedB.length, 1)
        assert.deepStrictEqual(receivedB[0], {
          event: 'export.completed',
          data: { jobId: 'job-1' },
        })

        // 实例 A 按会话强制踢人 -> 远端实例 B 上的对应连接立刻触发 onDisconnect
        assert.deepStrictEqual(hubA.getStats(), {
          totalConnections: 1,
          onlineUsers: 1,
          maxTotal: 5000,
          maxPerUser: 5,
        })
        const extraTab = hubB.subscribe('u-1', () => {}, {
          sessionId: 'sess-b',
          onDisconnect: () => {
            disconnectedB += 1
          },
        })
        const otherSession = hubB.subscribe('u-1', () => {}, { sessionId: 'sess-c' })
        const unsubscribed = hubB.subscribe('u-1', () => {}, {
          sessionId: 'sess-b',
          onDisconnect: () => {
            disconnectedB += 100
          },
        })
        unsubscribed?.()
        yield* hubA.disconnectSession('sess-b')
        yield* hubA.disconnectSession('sess-b')
        extraTab?.()
        assert.strictEqual(disconnectedB, 2)
        assert.strictEqual(hubB.getStats().totalConnections, 1)
        otherSession?.()

        // 定向公告到达远端后，只把该实例的在线用户交给受众查询。
        const delivered = Promise.withResolvers<SseEventMessage>()
        const rejected: SseEventMessage[] = []
        hubB.subscribe('remote-member', delivered.resolve)
        hubB.subscribe('remote-outsider', (msg) => rejected.push(msg))
        unsubA?.()
        const notice = { event: 'notice.published', data: { title: '远端定向公告' } }
        yield* hubA.publishNotice(
          {
            targetScope: 'roles',
            targetRoleIds: ['01900000-0000-7000-8000-000000000001'],
            targetDepartmentIds: [],
          },
          notice,
        )
        assert.deepStrictEqual(yield* Effect.promise(() => delivered.promise), notice)
        assert.deepStrictEqual(candidates, [['remote-member', 'remote-outsider']])
        assert.deepStrictEqual(rejected, [])

        unsubB?.()
        yield* Scope.close(scopeA, Exit.void)
        yield* Scope.close(scopeB, Exit.void)
      }),
    ).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect(
    'infoOverview、scanKeys 与 unlinkByPrefix 在 Stub 下支持安全元数据扫描与前缀批量清理',
    () =>
      Effect.gen(function* () {
        const redis = yield* RedisService

        yield* redis.set('authz:v0:u0:user-1', '{"secret":"never-expose"}', 300)
        yield* redis.set('ratelimit:ip:127.0.0.1', '3', 60)
        yield* redis.set('ratelimit:ip:10.0.0.1', '8', 60)
        yield* redis.set('cache:dict:status', '["ok"]', 120)
        yield* redis.get('cache:dict:status')
        yield* redis.get('cache:missing-key')

        const overview = yield* redis.infoOverview()
        assert.strictEqual(overview.mode, 'stub')
        assert.strictEqual(overview.connected, true)
        assert.strictEqual(overview.totalKeys, 4)
        assert.strictEqual(overview.keyspaceHits, 1)
        assert.strictEqual(overview.keyspaceMisses, 1)

        // scanKeys 只返回元数据，不暴露原始值，支持前缀与关键字过滤及分页游标
        const page1 = yield* redis.scanKeys({ prefix: 'ratelimit:', limit: 1 })
        assert.strictEqual(page1.items.length, 1)
        assert.strictEqual(page1.hasMore, true)
        assert.isNotNull(page1.nextCursor)
        assert.strictEqual(page1.items[0]?.type, 'string')
        assert.isTrue((page1.items[0]?.ttlSeconds ?? 0) > 0)

        const page2 = yield* redis.scanKeys({
          prefix: 'ratelimit:',
          cursor: page1.nextCursor,
          limit: 1,
        })
        assert.strictEqual(page2.items.length, 1)
        assert.strictEqual(page2.hasMore, false)
        assert.isNull(page2.nextCursor)

        const filtered = yield* redis.scanKeys({
          prefix: 'ratelimit:',
          keyword: '10.0.0.1',
          limit: 10,
        })
        assert.strictEqual(filtered.items.length, 1)
        assert.strictEqual(filtered.items[0]?.key, 'ratelimit:ip:10.0.0.1')

        // unlinkByPrefix 仅清理目标前缀，绝不影响 authz:* 或 cache:*
        const purged = yield* redis.unlinkByPrefix('ratelimit:', 100)
        assert.strictEqual(purged.deletedCount, 2)
        assert.strictEqual(purged.truncated, false)
        assert.isNull(yield* redis.get('ratelimit:ip:127.0.0.1'))
        assert.strictEqual(yield* redis.get('authz:v0:u0:user-1'), '{"secret":"never-expose"}')
        assert.strictEqual(yield* redis.get('cache:dict:status'), '["ok"]')
      }).pipe(Effect.provide(redisLayerStub())),
  )

  it.effect('真实 Redis 适配器禁止事务内发布，延迟执行到事务外则可发送', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() => createFakeRespPubSubServer(true)),
          (server) => Effect.promise(() => server.close()),
        )
        const redis = Context.get(
          yield* Layer.build(RedisService.layerLive(`redis://127.0.0.1:${server.port}`)),
          RedisService,
        )
        const publish = vi.spyOn(redis.rawClient!, 'publish').mockResolvedValue(1)
        const notify = redis.publish('test', 'event')
        const exit = yield* Effect.exit(
          notify.pipe(
            Effect.provideService(CurrentTx, {
              ownerFiberId: yield* Effect.fiberId,
              savepointCounter: { current: 0 },
              afterCommitHooks: [],
            }),
          ),
        )
        assert.isTrue(
          Exit.isFailure(exit) && Cause.pretty(exit.cause).includes('事务内禁止执行 Redis'),
        )
        assert.strictEqual(publish.mock.calls.length, 0)
        yield* notify
        assert.strictEqual(publish.mock.calls.length, 1)
      }),
    ),
  )

  it.effect('真实适配器在游标为 0 的末批按页返回全部键，且保留旧式 Redis 游标', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() => createFakeRespPubSubServer(true)),
          (server) => Effect.promise(() => server.close()),
        )
        const context = yield* Layer.build(
          RedisService.layerLive(`redis://127.0.0.1:${server.port}`),
        )
        const redis = Context.get(context, RedisService)
        const scan = vi
          .spyOn(redis.rawClient!, 'scan')
          .mockResolvedValue(['0', ['cache:a', 'cache:b', 'cache:skip', 'cache:d']])
        const first = yield* redis.scanKeys({ prefix: 'cache:', cursor: '17', limit: 2 })
        assert.deepStrictEqual(
          first.items.map((item) => item.key),
          ['cache:a', 'cache:b'],
        )
        assert.isTrue(first.hasMore)
        assert.isNotNull(first.nextCursor)

        const second = yield* redis.scanKeys({
          prefix: 'cache:',
          cursor: first.nextCursor!,
          limit: 2,
        })
        assert.deepStrictEqual(
          second.items.map((item) => item.key),
          ['cache:skip', 'cache:d'],
        )
        assert.isFalse(second.hasMore)
        assert.isNull(second.nextCursor)
        assert.deepStrictEqual(
          scan.mock.calls.map(([cursor]) => cursor),
          ['17', '17'],
        )
      }),
    ),
  )

  it.effect('按前缀清理用尽扫描轮次且 Redis 游标未结束时标记截断', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() => createFakeRespPubSubServer(true)),
          (server) => Effect.promise(() => server.close()),
        )
        const context = yield* Layer.build(
          RedisService.layerLive(`redis://127.0.0.1:${server.port}`),
        )
        const redis = Context.get(context, RedisService)
        const scan = vi.spyOn(redis.rawClient!, 'scan').mockResolvedValue(['172', []])
        const result = yield* redis.unlinkByPrefix('cache:')
        assert.deepStrictEqual(result, { deletedCount: 0, truncated: true })
        assert.strictEqual(scan.mock.calls.length, 200)
      }),
    ),
  )

  it('subscribeScoped 在 Redis 启动不可达时不阻塞 Layer 构建，恢复后重连补订频道，Scope 关闭时干净释放', async () => {
    const fakeServer = await createFakeRespPubSubServer(false)
    const appScope = Scope.makeUnsafe('sequential')
    let layerBuilt = false

    try {
      const redisLayer = RedisService.layerLive(`redis://127.0.0.1:${fakeServer.port}`, {
        subscribeAttemptTimeoutMs: 150,
        subscribeInitialBackoffMs: 40,
        subscribeMaxBackoffMs: 80,
      })
      const sseLayer = SseHubService.layer().pipe(Layer.provideMerge(redisLayer))

      const buildStart = performance.now()
      const ctx = await Effect.runPromise(Layer.buildWithScope(sseLayer, appScope))
      layerBuilt = true
      const buildElapsedMs = performance.now() - buildStart

      // 1. Redis 启动不可达时，Layer 构建必须立即返回（绝不阻塞进程启动与 SIGTERM）
      assert.isBelow(buildElapsedMs, 500)

      const hub = Context.get(ctx, SseHubService)
      const received: SseEventMessage[] = []
      const failCallback = vi.fn<() => void>(() => {
        throw new Error('模拟连接回调失败')
      })
      const recheck = vi.fn<() => void>()
      hub.subscribe('u-reconnect', failCallback, {
        onRecheck: failCallback,
        onDisconnect: failCallback,
      })
      const unsub = hub.subscribe(
        'u-reconnect',
        (msg) => {
          received.push(msg)
        },
        { onRecheck: recheck },
      )
      assert.isNotNull(unsub)

      // 等待后台重连至少经历一次失败尝试后再恢复服务
      await new Promise((resolve) => setTimeout(resolve, 120))
      assert.strictEqual(fakeServer.getSubscribeCount(), 0)

      // 2. Redis 恢复可用后，后台退避循环自动连上并补订频道
      fakeServer.setAccepting(true)
      await waitUntil(() => fakeServer.getSubscribeCount() >= 1)

      fakeServer.publishToSubscribers(
        'verluma:sse:broadcast',
        JSON.stringify({
          originId: 'remote-worker-1',
          kind: 'publish',
          userId: 'u-reconnect',
          message: { event: 'notice.new', data: { id: 'n-1' } },
        }),
      )
      await waitUntil(() => received.length === 1)
      assert.strictEqual(failCallback.mock.calls.length, 2)
      assert.strictEqual(recheck.mock.calls.length, 1)
      assert.strictEqual(hub.getStats().totalConnections, 1)
      assert.deepStrictEqual(received[0], { event: 'notice.new', data: { id: 'n-1' } })

      // 3. 模拟运行中 Redis 断线后恢复，必须自动重连并重新 SUBSCRIBE 频道
      const countBeforeDrop = fakeServer.getSubscribeCount()
      fakeServer.dropSubscribers()
      await waitUntil(() => fakeServer.getSubscribeCount() > countBeforeDrop)

      fakeServer.publishToSubscribers(
        'verluma:sse:broadcast',
        JSON.stringify({
          originId: 'remote-worker-2',
          kind: 'publish',
          userId: 'u-reconnect',
          message: { event: 'notice.new', data: { id: 'n-2' } },
        }),
      )
      await waitUntil(() => received.length === 2)
      assert.deepStrictEqual(received[1], { event: 'notice.new', data: { id: 'n-2' } })

      // 4. Scope 关闭时干净退订释放连接并中止后台 Fiber，不再发起重连
      unsub()
      await Effect.runPromise(Scope.close(appScope, Exit.void))
      await waitUntil(() => fakeServer.getActiveSocketCount() === 0)

      const countAfterClose = fakeServer.getSubscribeCount()
      await new Promise((resolve) => setTimeout(resolve, 150))
      assert.strictEqual(fakeServer.getSubscribeCount(), countAfterClose)
      assert.isAtLeast(fakeServer.getUnsubscribeCount(), 1)
    } finally {
      if (layerBuilt) {
        // oxlint-disable-next-line verluma/no-empty-catch -- Scope 清理失败时仍需关闭测试用 Redis 服务器。
        await Effect.runPromise(Scope.close(appScope, Exit.void)).catch(() => undefined)
      }
      await fakeServer.close()
    }
  })

  it('TCP 已连接但订阅回执超时会自动重连，确认后空闲无需重订', async () => {
    const server = await createFakeRespPubSubServer(true, { ignoreFirstSubscribe: true })
    const scope = Scope.makeUnsafe('sequential')
    const events: string[] = []
    try {
      const layer = RedisService.layerLive(`redis://127.0.0.1:${server.port}`, {
        subscribeAttemptTimeoutMs: 100,
        subscribeInitialBackoffMs: 20,
      })
      const redis = Context.get(
        await Effect.runPromise(Layer.buildWithScope(layer, scope)),
        RedisService,
      )
      await Effect.runPromise(
        redis
          .subscribeScoped(
            'sessions',
            (message) => events.push(message),
            () => events.push('ack'),
          )
          .pipe(Effect.provideService(Scope.Scope, scope)),
      )
      await waitUntil(() => events.includes('ack'), 1_500)
      await new Promise((resolve) => setTimeout(resolve, 200))
      server.publishToSubscribers('sessions', 'notice')
      await waitUntil(() => events.includes('notice'))
      assert.deepStrictEqual(events, ['ack', 'notice'])
      assert.strictEqual(server.getSubscribeCount(), 2)
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      await server.close()
    }
  })

  it('订阅回执与首条消息在同一帧读取时，首次连接和重连均先复核再投递', async () => {
    const server = await createFakeRespPubSubServer(true, { firstMessage: 'notice' })
    const scope = Scope.makeUnsafe('sequential')
    const events: string[] = []
    let rejectConfirmation = false
    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(RedisService.layerLive(`redis://127.0.0.1:${server.port}`), scope),
      )
      const redis = Context.get(context, RedisService)
      await Effect.runPromise(
        redis
          .subscribeScoped(
            'sessions',
            (message) => events.push(message),
            () => {
              if (rejectConfirmation) {
                events.push('rejected')
                throw new Error('模拟订阅确认失败')
              }
              events.push('ack')
            },
          )
          .pipe(Effect.provideService(Scope.Scope, scope)),
      )
      await waitUntil(() => events.length >= 2)
      assert.deepStrictEqual(events, ['ack', 'notice'])
      server.dropSubscribers()
      await waitUntil(() => events.length >= 4)
      assert.deepStrictEqual(events, ['ack', 'notice', 'ack', 'notice'])
      assert.strictEqual(server.getSubscribeCount(), 2)
      rejectConfirmation = true
      server.dropSubscribers()
      await waitUntil(() => events.includes('rejected'))
      rejectConfirmation = false
      server.publishToSubscribers('sessions', 'next')
      await waitUntil(() => events.includes('next'))
      assert.deepStrictEqual(
        events.filter((event) => event !== 'rejected'),
        ['ack', 'notice', 'ack', 'notice', 'ack', 'next'],
      )
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      await server.close()
    }
  })

  it('isLockContentionError 精准区分锁竞争与网络/超时/熔断故障', () => {
    assert.isTrue(
      isLockContentionError(
        new LockAcquisitionError(
          'lock:order:1',
          1,
          new Error('Lock "lock:order:1" is already held'),
        ),
      ),
    )
    assert.isTrue(
      isLockContentionError(
        new LockAcquisitionError('lock:order:1', 1, new Error('Lock already held')),
      ),
    )
    // 底层网络错误 / 超时 / 熔断器开启 / 有效期超限一律归类为基础设施故障（非 409）
    assert.isFalse(
      isLockContentionError(
        new LockAcquisitionError(
          'lock:order:1',
          1,
          new Error('Failed to acquire lock: ECONNREFUSED'),
        ),
      ),
    )
    assert.isFalse(
      isLockContentionError(
        new LockAcquisitionError(
          'lock:order:1',
          0,
          new Error('Circuit breaker is open - Redis is failing'),
        ),
      ),
    )
    assert.isFalse(
      isLockContentionError(
        new LockAcquisitionError(
          'lock:order:1',
          1,
          new Error(
            'Lock validity time exceeded: acquiring took 600ms + 5ms clock drift >= 500ms TTL',
          ),
        ),
      ),
    )
    assert.isFalse(isLockContentionError(new Error('raw error')))
  })

  it.effect('withLock 在 Redis 底层故障时映射为 500 INTERNAL_SERVER_ERROR，绝不误报 409', () =>
    Effect.gen(function* () {
      const baseAdapter = new MemoryAdapter()
      const brokenAdapter: RedisAdapter = {
        setNX: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:6379')),
        get: (k) => baseAdapter.get(k),
        del: (k) => baseAdapter.del(k),
        delIfMatch: (k, v) => baseAdapter.delIfMatch(k, v),
        extendIfMatch: (k, v, t) => baseAdapter.extendIfMatch(k, v, t),
        atomicExtend: (k, v, m, n) => baseAdapter.atomicExtend(k, v, m, n),
        batchSetNX: (ks, vs, t) => baseAdapter.batchSetNX(ks, vs, t),
        inspect: (k) => baseAdapter.inspect(k),
        ping: () => baseAdapter.ping(),
        isConnected: () => false,
        disconnect: () => baseAdapter.disconnect(),
      }

      const exit = yield* Effect.exit(
        Effect.gen(function* () {
          const redis = yield* RedisService
          return yield* redis.withLock(
            'order:redis-down',
            { ttlMs: 3_000, retryAttempts: 0 },
            Effect.succeed('never'),
          )
        }).pipe(Effect.provide(redisLayerStub({ lockAdapter: brokenAdapter }))),
      )

      if (Exit.isSuccess(exit)) {
        throw new Error('期望 Redis 故障时抢锁失败，但实际返回成功')
      }
      const err = Cause.squash(exit.cause) as { code: string; status: number }
      assert.strictEqual(err.code, 'INTERNAL_SERVER_ERROR')
      assert.strictEqual(err.status, 500)
    }),
  )

  it('withLock 在 layerLive 面对真实 Redis 连接不可达时返回 500 而非 409', async () => {
    const fakeServer = await createFakeRespPubSubServer(false)
    const appScope = Scope.makeUnsafe('sequential')
    let built = false

    try {
      const ctx = await Effect.runPromise(
        Layer.buildWithScope(
          RedisService.layerLive(`redis://127.0.0.1:${fakeServer.port}`),
          appScope,
        ),
      )
      built = true
      const redis = Context.get(ctx, RedisService)

      const exit = await Effect.runPromiseExit(
        redis.withLock(
          'order:live-down',
          { ttlMs: 1_000, retryAttempts: 0 },
          Effect.succeed('nope'),
        ),
      )
      if (Exit.isSuccess(exit)) {
        throw new Error('期望 Redis 连接断开时抢锁失败，但实际返回成功')
      }
      const err = Cause.squash(exit.cause) as { code: string; status: number }
      assert.strictEqual(err.code, 'INTERNAL_SERVER_ERROR')
      assert.strictEqual(err.status, 500)
    } finally {
      if (built) {
        // oxlint-disable-next-line verluma/no-empty-catch -- Scope 清理失败时仍需关闭测试用 Redis 服务器。
        await Effect.runPromise(Scope.close(appScope, Exit.void)).catch(() => undefined)
      }
      await fakeServer.close()
    }
  })

  it('withLock 原生自动续期按周期调用 atomicExtend，并在临界区结束后立刻停止与释放锁', async () => {
    const baseAdapter = new MemoryAdapter()
    let extendCount = 0
    let releaseCount = 0

    const trackingAdapter: RedisAdapter = {
      setNX: (k, v, t) => baseAdapter.setNX(k, v, t),
      get: (k) => baseAdapter.get(k),
      del: (k) => baseAdapter.del(k),
      delIfMatch: (k, v) => {
        releaseCount += 1
        return baseAdapter.delIfMatch(k, v)
      },
      extendIfMatch: (k, v, t) => baseAdapter.extendIfMatch(k, v, t),
      atomicExtend: (k, v, m, n) => {
        extendCount += 1
        return baseAdapter.atomicExtend(k, v, m, n)
      },
      batchSetNX: (ks, vs, t) => baseAdapter.batchSetNX(ks, vs, t),
      inspect: (k) => baseAdapter.inspect(k),
      ping: () => baseAdapter.ping(),
      isConnected: () => baseAdapter.isConnected(),
      disconnect: () => baseAdapter.disconnect(),
    }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const done = yield* Deferred.make<void>()
        const redis = yield* RedisService

        const holder = yield* Effect.forkChild(
          redis.withLock(
            'job:long-running',
            { ttlMs: 180, renewIntervalMs: 45, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(done)
              return 'finished'
            }),
          ),
        )

        yield* Deferred.await(entered)
        assert.strictEqual(extendCount, 0)

        // 等待约 3 次续期周期，验证 redlock-universal 原生自动续期按预期周期调用 atomicExtend
        yield* Effect.tryPromise(() => waitUntil(() => extendCount >= 2, 1_500))
        const countBeforeFinish = extendCount
        assert.isAtLeast(countBeforeFinish, 2)

        // 临界区结束 -> 释放锁且自动续期定时器立即清理，后续不再触发 atomicExtend
        yield* Deferred.succeed(done, undefined)
        const value = yield* Fiber.join(holder)
        assert.strictEqual(releaseCount, 1)

        const countAfterFinish = extendCount
        yield* Effect.sleep(120)
        assert.strictEqual(extendCount, countAfterFinish)
        return value
      }).pipe(Effect.provide(redisLayerStub({ lockAdapter: trackingAdapter }))),
    )

    assert.strictEqual(result, 'finished')
  })

  it('withLock 默认 lock.using（未传 renewIntervalMs）超过初始 ttlMs 仍由原生 80% 阈值自动续期保活', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const redis = yield* RedisService
        const acquired = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()

        const holder = yield* Effect.forkChild(
          redis.withLock(
            'job:default-using-renew',
            { ttlMs: 400, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(acquired, undefined)
              yield* Deferred.await(release)
              return 'default-using-ok'
            }),
          ),
        )

        yield* Deferred.await(acquired)
        // 超过初始 400ms TTL 后竞争者抢锁仍应返回 409 CONFLICT
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(480))
        const contenderExit = yield* Effect.exit(
          redis.withLock(
            'job:default-using-renew',
            { ttlMs: 400, retryAttempts: 0 },
            Effect.succeed('x'),
          ),
        )
        if (Exit.isSuccess(contenderExit)) {
          throw new Error('默认 lock.using 已续期保活，竞争者不应在临界区执行期间重入')
        }
        const contenderErr = Cause.squash(contenderExit.cause) as { code: string; status: number }
        assert.strictEqual(contenderErr.code, 'CONFLICT')
        assert.strictEqual(contenderErr.status, 409)

        yield* Deferred.succeed(release, undefined)
        const holderResult = yield* Fiber.join(holder)
        const after = yield* redis.withLock(
          'job:default-using-renew',
          { ttlMs: 400, retryAttempts: 0 },
          Effect.succeed('after-default-ok'),
        )
        return { holderResult, after }
      }).pipe(Effect.provide(redisLayerStub())),
    )

    assert.deepStrictEqual(result, { holderResult: 'default-using-ok', after: 'after-default-ok' })
  })

  it('withLock 真实时钟下超过初始 ttlMs 仍由自动续期保活，阻止并发重入并在结束后释放', async () => {
    const ttlMs = 1_000
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const redis = yield* RedisService
        const acquired = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()

        const holder = yield* Effect.forkChild(
          redis.withLock(
            'job:real-ttl-renew',
            { ttlMs, renewIntervalMs: 100, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(acquired, undefined)
              yield* Deferred.await(release)
              return 'renewed-ok'
            }),
          ),
        )

        yield* Deferred.await(acquired)
        // 竞争者在初始租约到期后进入，持有者一直等到断言结束才释放。
        yield* Effect.sleep(ttlMs + 100)
        const contenderExit = yield* Effect.exit(
          redis.withLock('job:real-ttl-renew', { ttlMs, retryAttempts: 0 }, Effect.succeed('x')),
        )
        if (Exit.isSuccess(contenderExit)) {
          throw new Error('锁已续期保活，竞争者不应在临界区执行期间重入')
        }
        const contenderErr = Cause.squash(contenderExit.cause) as { code: string; status: number }
        assert.strictEqual(contenderErr.code, 'CONFLICT')
        assert.strictEqual(contenderErr.status, 409)

        yield* Deferred.succeed(release, undefined)
        const holderResult = yield* Fiber.join(holder)
        // 持有者释放后新请求立刻抢锁成功
        const after = yield* redis.withLock(
          'job:real-ttl-renew',
          { ttlMs, retryAttempts: 0 },
          Effect.succeed('after-ok'),
        )
        return { holderResult, after }
      }).pipe(Effect.provide(redisLayerStub())),
    )

    assert.deepStrictEqual(result, { holderResult: 'renewed-ok', after: 'after-ok' })
  })

  it('withLock 续期失锁/异常、maxHoldMs 超时与外部 Fiber 中断时，均立即中断临界区并安全释放锁', async () => {
    // 场景 1：atomicExtend 返回失锁（resultCode=-1）-> signal.abort() 中断临界区并返回 409 CONFLICT
    const baseLost = new MemoryAdapter()
    const lostAdapter: RedisAdapter = {
      setNX: (k, v, t) => baseLost.setNX(k, v, t),
      get: (k) => baseLost.get(k),
      del: (k) => baseLost.del(k),
      delIfMatch: (k, v) => baseLost.delIfMatch(k, v),
      extendIfMatch: (k, v, t) => baseLost.extendIfMatch(k, v, t),
      atomicExtend: () =>
        Promise.resolve({
          resultCode: -1,
          actualTTL: -2,
          message: 'Lock key "lock:job:lock-stolen" no longer exists',
        }),
      batchSetNX: (ks, vs, t) => baseLost.batchSetNX(ks, vs, t),
      inspect: (k) => baseLost.inspect(k),
      ping: () => baseLost.ping(),
      isConnected: () => baseLost.isConnected(),
      disconnect: () => baseLost.disconnect(),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        let lostInterrupted = false
        const lostEntered = yield* Deferred.make<void>()
        const redis = yield* RedisService

        const fiber = yield* Effect.forkChild(
          redis.withLock(
            'job:lock-stolen',
            { ttlMs: 200, renewIntervalMs: 40, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(lostEntered, undefined)
              return yield* Effect.never
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  lostInterrupted = true
                }),
              ),
            ),
          ),
        )

        yield* Deferred.await(lostEntered)
        const exit = yield* Fiber.await(fiber)
        if (Exit.isSuccess(exit)) {
          throw new Error('期望失锁时中断临界区并失败')
        }
        const err = Cause.squash(exit.cause) as { code: string; status: number }
        assert.strictEqual(err.code, 'CONFLICT')
        assert.strictEqual(err.status, 409)
        assert.isTrue(lostInterrupted)
      }).pipe(Effect.provide(redisLayerStub({ lockAdapter: lostAdapter }))),
    )

    // 场景 2：atomicExtend 抛出 Redis 网络/超时异常 -> signal.abort() 中断临界区并返回 500 INTERNAL_SERVER_ERROR
    const baseErr = new MemoryAdapter()
    const failingExtendAdapter: RedisAdapter = {
      setNX: (k, v, t) => baseErr.setNX(k, v, t),
      get: (k) => baseErr.get(k),
      del: (k) => baseErr.del(k),
      delIfMatch: (k, v) => baseErr.delIfMatch(k, v),
      extendIfMatch: (k, v, t) => baseErr.extendIfMatch(k, v, t),
      atomicExtend: () => Promise.reject(new Error('Redis connection reset during extend')),
      batchSetNX: (ks, vs, t) => baseErr.batchSetNX(ks, vs, t),
      inspect: (k) => baseErr.inspect(k),
      ping: () => baseErr.ping(),
      isConnected: () => baseErr.isConnected(),
      disconnect: () => baseErr.disconnect(),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        let extendErrInterrupted = false
        const errEntered = yield* Deferred.make<void>()
        const redis = yield* RedisService

        const fiber = yield* Effect.forkChild(
          redis.withLock(
            'job:extend-boom',
            { ttlMs: 200, renewIntervalMs: 40, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(errEntered, undefined)
              return yield* Effect.never
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  extendErrInterrupted = true
                }),
              ),
            ),
          ),
        )

        yield* Deferred.await(errEntered)
        const exit = yield* Fiber.await(fiber)
        if (Exit.isSuccess(exit)) {
          throw new Error('期望续期故障时中断临界区并失败')
        }
        const err = Cause.squash(exit.cause) as { code: string; status: number }
        assert.strictEqual(err.code, 'INTERNAL_SERVER_ERROR')
        assert.strictEqual(err.status, 500)
        assert.isTrue(extendErrInterrupted)
      }).pipe(Effect.provide(redisLayerStub({ lockAdapter: failingExtendAdapter }))),
    )

    // 场景 3：配置 maxHoldMs 超时护栏 -> 超限时中断临界区并释放锁
    await Effect.runPromise(
      Effect.gen(function* () {
        let timeoutInterrupted = false
        const timeoutEntered = yield* Deferred.make<void>()
        const redis = yield* RedisService

        const fiber = yield* Effect.forkChild(
          redis.withLock(
            'job:max-hold',
            { ttlMs: 500, renewIntervalMs: 100, maxHoldMs: 90, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(timeoutEntered, undefined)
              return yield* Effect.never
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  timeoutInterrupted = true
                }),
              ),
            ),
          ),
        )

        yield* Deferred.await(timeoutEntered)
        const exit = yield* Fiber.await(fiber)
        if (Exit.isSuccess(exit)) {
          throw new Error('期望超过 maxHoldMs 时中断临界区并失败')
        }
        const err = Cause.squash(exit.cause) as { code: string; status: number }
        assert.strictEqual(err.code, 'INTERNAL_SERVER_ERROR')
        assert.strictEqual(err.status, 500)
        assert.isTrue(timeoutInterrupted)

        // 锁已释放，可立即重新获取
        const reacquired = yield* redis.withLock(
          'job:max-hold',
          { ttlMs: 500, retryAttempts: 0 },
          Effect.succeed('ok-after-timeout'),
        )
        assert.strictEqual(reacquired, 'ok-after-timeout')
      }).pipe(Effect.provide(redisLayerStub())),
    )

    // 场景 4：外部调用方中断 Fiber -> 立即中断临界区，停止续期并安全释放锁
    const baseCancel = new MemoryAdapter()
    let cancelReleaseCount = 0
    let cancelExtendCount = 0
    const cancelAdapter: RedisAdapter = {
      setNX: (k, v, t) => baseCancel.setNX(k, v, t),
      get: (k) => baseCancel.get(k),
      del: (k) => baseCancel.del(k),
      delIfMatch: (k, v) => {
        cancelReleaseCount += 1
        return baseCancel.delIfMatch(k, v)
      },
      extendIfMatch: (k, v, t) => baseCancel.extendIfMatch(k, v, t),
      atomicExtend: (k, v, m, n) => {
        cancelExtendCount += 1
        return baseCancel.atomicExtend(k, v, m, n)
      },
      batchSetNX: (ks, vs, t) => baseCancel.batchSetNX(ks, vs, t),
      inspect: (k) => baseCancel.inspect(k),
      ping: () => baseCancel.ping(),
      isConnected: () => baseCancel.isConnected(),
      disconnect: () => baseCancel.disconnect(),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        let callerInterrupted = false
        const entered = yield* Deferred.make<void>()
        const redis = yield* RedisService

        const fiber = yield* Effect.forkChild(
          redis.withLock(
            'job:caller-cancel',
            { ttlMs: 300, renewIntervalMs: 50, retryAttempts: 0 },
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined)
              return yield* Effect.never
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  callerInterrupted = true
                }),
              ),
            ),
          ),
        )

        yield* Deferred.await(entered)
        yield* Fiber.interrupt(fiber)
        assert.isTrue(callerInterrupted)
        assert.strictEqual(cancelReleaseCount, 1)

        // 中断后锁已释放、可立即重新获取，且不再触发续期
        const extendCountAfterCancel = cancelExtendCount
        const reacquired = yield* redis.withLock(
          'job:caller-cancel',
          { ttlMs: 300, retryAttempts: 0 },
          Effect.succeed('ok-after-cancel'),
        )
        assert.strictEqual(reacquired, 'ok-after-cancel')
        yield* Effect.sleep(90)
        assert.strictEqual(cancelExtendCount, extendCountAfterCancel)
      }).pipe(Effect.provide(redisLayerStub({ lockAdapter: cancelAdapter }))),
    )

    // 场景 5：临界区处于不可中断区、失锁后仍尝试返回成功值 -> 绝不允许返回成功，必须映射为 409 CONFLICT
    const baseRace = new MemoryAdapter()
    let extendTriggered = false
    const raceAdapter: RedisAdapter = {
      setNX: (k, v, t) => baseRace.setNX(k, v, t),
      get: (k) => baseRace.get(k),
      del: (k) => baseRace.del(k),
      delIfMatch: (k, v) => baseRace.delIfMatch(k, v),
      extendIfMatch: (k, v, t) => baseRace.extendIfMatch(k, v, t),
      atomicExtend: () => {
        extendTriggered = true
        return Promise.resolve({
          resultCode: -1,
          actualTTL: 100,
          message: 'Lock value changed - lock stolen (100ms remaining)',
        })
      },
      batchSetNX: (ks, vs, t) => baseRace.batchSetNX(ks, vs, t),
      inspect: (k) => baseRace.inspect(k),
      ping: () => baseRace.ping(),
      isConnected: () => baseRace.isConnected(),
      disconnect: () => baseRace.disconnect(),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const redis = yield* RedisService
        const exit = yield* Effect.exit(
          redis.withLock(
            'job:uninterruptible-stolen',
            { ttlMs: 200, renewIntervalMs: 30, retryAttempts: 0 },
            Effect.uninterruptible(
              Effect.gen(function* () {
                yield* Effect.tryPromise(() => waitUntil(() => extendTriggered, 1_500))
                yield* Effect.sleep(20)
                return 'must-not-succeed'
              }),
            ),
          ),
        )
        if (Exit.isSuccess(exit)) {
          throw new Error('失锁后绝不允许返回临界区成功值')
        }
        const err = Cause.squash(exit.cause) as { code: string; status: number }
        assert.strictEqual(err.code, 'CONFLICT')
        assert.strictEqual(err.status, 409)
      }).pipe(Effect.provide(redisLayerStub({ lockAdapter: raceAdapter }))),
    )
  })

  it('临界区返回后仍等待进行中的续期，安全余量不足时返回 409', async () => {
    const adapter = new MemoryAdapter()
    const started = Promise.withResolvers<void>()
    const criticalSectionFinished = Promise.withResolvers<void>()
    const extended = Promise.withResolvers<Awaited<ReturnType<RedisAdapter['atomicExtend']>>>()
    const extend = vi.spyOn(adapter, 'atomicExtend').mockImplementation(() => {
      started.resolve()
      return extended.promise
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        const redis = yield* RedisService
        const fiber = yield* Effect.forkChild(
          redis.withLock(
            'job:pending-extension',
            { ttlMs: 150, renewIntervalMs: 20 },
            Effect.tryPromise(() => started.promise).pipe(
              Effect.ensuring(Effect.sync(() => criticalSectionFinished.resolve())),
            ),
          ),
        )
        yield* Effect.tryPromise(() => criticalSectionFinished.promise)
        extended.resolve({ resultCode: 0, actualTTL: 1, message: '锁的续期安全余量不足' })
        const exit = yield* Fiber.await(fiber)
        if (Exit.isSuccess(exit)) {
          throw new Error('续期拒绝后不能返回临界区成功值')
        }
        assert.include(Cause.squash(exit.cause), { code: 'CONFLICT', status: 409 })
        assert.strictEqual(
          yield* Effect.tryPromise(() => adapter.get('lock:job:pending-extension')),
          null,
        )
        assert.strictEqual(extend.mock.calls.length, 1)
      }).pipe(Effect.provide(redisLayerStub({ lockAdapter: adapter }))),
    )
  })

  it('resolveCacheServerVersion 优先识别 Valkey 版本并兼容原生 Redis', () => {
    assert.strictEqual(
      resolveCacheServerVersion(
        new Map([
          ['valkey_version', '8.1.4'],
          ['redis_version', '7.2.4'],
        ]),
      ),
      'Valkey 8.1.4',
    )
    assert.strictEqual(resolveCacheServerVersion(new Map([['redis_version', '7.4.2']])), '7.4.2')
    assert.strictEqual(resolveCacheServerVersion(new Map()), null)
  })
})
