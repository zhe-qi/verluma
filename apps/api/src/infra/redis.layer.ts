import { randomUUID } from 'node:crypto'

import { Context, Effect, Exit, Fiber, Layer, Option, type Scope } from 'effect'
import { Redis } from 'ioredis'
import {
  IoredisAdapter,
  LockAcquisitionError,
  createLock,
  executeWithAutoExtension,
  type ExtendedAbortSignal,
  type RedisAdapter,
} from 'redlock-universal'
import { type z } from 'zod'

import { type AppError, appError } from '#shared/errors'
import { HealthRegistry } from '@verluma/runtime'

import { assertOutsideTransaction } from './db.layer.ts'
import type { PostgresState } from './postgres-state.ts'

/** 缓存空值占位符：防止高频查询不存在的 ID 穿透击穿 PostgreSQL */
export const NULL_CACHE_VALUE = '__VERLUMA_NULL__'
export const DEFAULT_NULL_CACHE_TTL_SECONDS = 60

export interface CacheJsonOptions {
  /** 命中有效数据时的缓存 TTL（秒） */
  readonly ttlSeconds: number
  /** 未命中（返回 `null`）时的短空值缓存 TTL（秒），默认 60s */
  readonly nullTtlSeconds?: number
}

interface CacheFillOptions extends CacheJsonOptions {
  /** 回源期间发生失效时，仅将结果交还原请求。 */
  readonly canStore?: () => boolean
  /** 其他实例已删除或替换回填凭证，本机排队的请求需要重新读取。 */
  readonly onLeaseLost?: () => void
}

export interface LockOptions {
  readonly ttlMs: number
  readonly retryAttempts?: number
  readonly retryDelayMs?: number
  /** 可选自动续期间隔（毫秒）；默认由 `redlock-universal` 原生在消耗约 80% TTL 时触发原子续期 */
  readonly renewIntervalMs?: number
  /** 可选临界区最大持有时长护栏（毫秒）；超限时强制中断临界区并释放锁 */
  readonly maxHoldMs?: number
}

export interface RedisInfoOverview {
  readonly mode: 'redis' | 'stub' | 'postgres'
  readonly expiredCount?: number
  readonly connected: boolean
  readonly redisVersion: string | null
  readonly usedMemoryBytes: number | null
  readonly usedMemoryHuman: string | null
  readonly totalKeys: number
  readonly keyspaceHits: number | null
  readonly keyspaceMisses: number | null
}

export interface RedisScanKeysOptions {
  readonly prefix: string
  readonly keyword?: string
  readonly cursor?: string
  readonly limit?: number
}

export interface RedisScannedKeyEntry {
  readonly key: string
  readonly type: string
  readonly ttlSeconds: number
  readonly sizeBytes: number | null
}

export interface RedisScanKeysResult {
  readonly items: readonly RedisScannedKeyEntry[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
  readonly scannedCount: number
}

export interface RedisUnlinkByPrefixResult {
  readonly deletedCount: number
  readonly truncated: boolean
}

export interface RedisServiceShape {
  /** 兼容现有 Layer 标识，专用原子操作由所选生产适配器提供。 */
  readonly postgres?: PostgresState
  readonly get: (key: string) => Effect.Effect<string | null, AppError>
  readonly mget: (...keys: readonly string[]) => Effect.Effect<readonly (string | null)[], AppError>
  /** 原子读取并删除（用于一次性人机验证 challenge / 票据核销，防止并发重放） */
  readonly getDel: (key: string) => Effect.Effect<string | null, AppError>
  readonly set: (key: string, value: string, ttlSeconds?: number) => Effect.Effect<void, AppError>
  readonly del: (...keys: readonly string[]) => Effect.Effect<number, AppError>
  readonly incr: (key: string) => Effect.Effect<number, AppError>
  /**
   * 单 Lua 脚本原子自增并刷新 TTL（`INCR` + `EXPIRE` 一次 RTT），
   * 消除分两步执行时 `INCR` 成功而 `EXPIRE` 失败导致计数键永不过期的竞态。
   */
  readonly incrWithExpire: (key: string, ttlSeconds: number) => Effect.Effect<number, AppError>
  /**
   * 读取鉴权缓存版本号（全局 `authz:ver` / 作用域 `authz:ver:{scope}`）：版本号只增不减，
   * 作为权限主体缓存的 key 前缀实现角色/部门变更秒级全量失效，未初始化时返回 0。
   */
  readonly getAuthzVersion: (scope?: string) => Effect.Effect<number, AppError>
  /** 递增全局鉴权缓存版本号（`INCR`），返回递增后的新版本号，用于角色/部门树等全局写操作后主动失效 */
  readonly bumpAuthzVersion: (scope?: string) => Effect.Effect<number, AppError>
  /** 递增单用户鉴权版本号（`INCR authz:uver:{userId}`），用于单用户状态/部门/角色分配变更秒级失效而不引起全站雪崩 */
  readonly bumpUserAuthzVersion: (userId: string, scope?: string) => Effect.Effect<number, AppError>
  /**
   * 单次 Redis RTT 原子读取全局版本号、单用户版本号与对应权限主体缓存：
   * - 生产态通过 `ioredis` Lua `defineCommand`（`EVALSHA`）1 次 RTT 完成；
   * - 版本号缺失或被篡改为非数字时按 0 兜底，保证读取永不因脏版本号崩溃。
   */
  readonly getPrincipalCache: (
    userId: string,
    scope?: string,
  ) => Effect.Effect<{ readonly key: string; readonly raw: string | null }, AppError>
  readonly ping: Effect.Effect<string, AppError>
  /** 读取 Redis 概览元数据（版本、内存、O(1) DBSIZE、命中统计），严禁使用 `KEYS *` */
  readonly infoOverview: () => Effect.Effect<RedisInfoOverview, AppError>
  /** 基于 `SCAN` 游标按前缀分批扫描键元数据（仅返回 key/type/ttl/size，绝不读取原始 value） */
  readonly scanKeys: (options: RedisScanKeysOptions) => Effect.Effect<RedisScanKeysResult, AppError>
  /** 基于 `SCAN` + 分批 `UNLINK` 按前缀受控清理键（严禁空前缀与 `FLUSHDB`/`FLUSHALL`） */
  readonly unlinkByPrefix: (
    prefix: string,
    maxKeys?: number,
  ) => Effect.Effect<RedisUnlinkByPrefixResult, AppError>
  /** 向指定 Pub/Sub 频道发布消息（用于跨实例 SSE 事件广播与会话强踢通知） */
  readonly publish: (channel: string, message: string) => Effect.Effect<number, AppError>
  /**
   * 绑定 Effect `Scope` 订阅指定 Pub/Sub 频道（生产态使用独立 `duplicate()` 连接隔离订阅模式，退出时自动退订释放）。
   */
  readonly subscribeScoped: (
    channel: string,
    onMessage: (message: string) => void,
    onSubscribed?: () => void,
  ) => Effect.Effect<void, AppError, Scope.Scope>
  /** 仅限基础设施层（如 `@fastify/rate-limit`）复用的底层 `ioredis` 客户端，Stub 态为 `undefined` */
  readonly rawClient?: Redis
  /** 带 `NULL_CACHE_VALUE` 防空值穿透与 Zod 结构校验的 JSON 缓存读写助手（脏缓存自动删键回源） */
  readonly getOrSetJson: <T, E, R>(
    key: string,
    schema: z.ZodType<T>,
    options: CacheFillOptions,
    loader: Effect.Effect<T | null, E, R>,
  ) => Effect.Effect<T | null, E | AppError, R>
  /**
   * 获取防重分布式锁并绑定 Effect `Scope` 自动释放（单文件隔离 `0.x` 包 `redlock-universal`）。
   * 单实例/主从哨兵场景下走单节点 `SET NX PX` + Lua 原子释放，抢锁失败返回 409 `CONFLICT`。
   */
  readonly withLock: <A, E, R>(
    resource: string,
    options: LockOptions,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | AppError, R>
}

const SENSITIVE_REDIS_KEY_PREFIXES = [
  'session:',
  'verification:',
  'captcha:',
  'dbsc:',
  'step-up:',
] as const

/** 日志/错误诊断专用键名脱敏：严禁把会话令牌、验证码或设备绑定凭据写入日志/OTEL */
export function redactRedisKeyForLog(key: string): string {
  for (const prefix of SENSITIVE_REDIS_KEY_PREFIXES) {
    if (key.startsWith(prefix)) {
      return `${prefix}[REDACTED]`
    }
  }
  return key
}

function sanitizeRedisCause(cause: unknown): unknown {
  if (!(cause instanceof Error)) {
    return cause
  }
  const sanitized = new Error(cause.message)
  sanitized.name = cause.name
  // 剥离 ioredis 异常对象附带的 command.args，防止明文会话令牌或完整会话 JSON 随 Cause 落盘
  if ('code' in cause && typeof (cause as { code?: unknown }).code === 'string') {
    ;(sanitized as { code?: string }).code = (cause as { code: string }).code
  }
  return sanitized
}

function mapRedisError(cause: unknown, why: string): AppError {
  return appError('INTERNAL_SERVER_ERROR', undefined, {
    cause: sanitizeRedisCause(cause),
    why,
  })
}

/** 鉴权缓存版本号 Redis key：全局维度 `authz:ver`，租户/作用域维度 `authz:ver:{scope}` */
function authzVersionKey(scope?: string): string {
  return scope === undefined ? 'authz:ver' : `authz:ver:${scope}`
}

/** 单用户鉴权缓存版本号 Redis key：`authz:uver:{userId}` / `authz:uver:{scope}:{userId}` */
function userAuthzVersionKey(userId: string, scope?: string): string {
  return scope === undefined ? `authz:uver:${userId}` : `authz:uver:${scope}:${userId}`
}

/** 权限主体缓存键前缀（供 Lua 脚本与 TS 构造共享唯一前缀定义） */
export function principalCacheKeyPrefix(scope?: string): string {
  return scope === undefined
    ? 'authz:principal:actions-v1:v'
    : `authz:principal:actions-v1:${scope}:v`
}

/**
 * 权限主体缓存键唯一真理源：组合全局策略版本 `v{globalVersion}` 与单用户版本 `u{userVersion}`。
 * - 全局角色/部门树变更递增 `globalVersion` 实现全站秒级失效；
 * - 单用户状态/部门/角色分配变更仅递增 `userVersion`，既避免全站缓存雪崩，又免疫并发回源旧值覆盖。
 */
export function buildPrincipalCacheKey(
  globalVersion: number,
  userId: string,
  userVersion = 0,
  scope?: string,
): string {
  return `${principalCacheKeyPrefix(scope)}${globalVersion}:u${userVersion}:${userId}`
}

function parseAuthzVersion(raw: string | null): number {
  if (raw === null) {
    return 0
  }
  const parsed = Number.parseInt(raw, 10)
  // 脏值（被人工改写为非数字）按 0 处理，保证版本号读取永不因缓存脏数据失败
  return Number.isNaN(parsed) ? 0 : parsed
}

/** 转义 Redis SCAN MATCH 的 glob 特殊字符，防止调用方前缀触发通配符注入 */
function escapeRedisGlob(raw: string): string {
  return raw.replaceAll(/([\\*?[\]^])/g, '\\$1')
}

/** 解析 `REDIS INFO` 响应为键值表 */
function parseRedisInfoMap(raw: string): Map<string, string> {
  const result = new Map<string, string>()
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue
    }
    const idx = trimmed.indexOf(':')
    if (idx <= 0) {
      continue
    }
    result.set(trimmed.slice(0, idx), trimmed.slice(idx + 1))
  }
  return result
}

/**
 * 从 `INFO server` 键值表解析缓存服务端版本：
 * Valkey 会同时返回 `valkey_version` 与协议兼容字段 `redis_version`（如 7.2.4），
 * 优先识别 `valkey_version` 以免运维监控页误显示为旧版 Redis。
 */
export function resolveCacheServerVersion(server: ReadonlyMap<string, string>): string | null {
  const valkeyVersion = server.get('valkey_version')?.trim()
  if (valkeyVersion) {
    return `Valkey ${valkeyVersion}`
  }
  const redisVersion = server.get('redis_version')?.trim()
  return redisVersion ? redisVersion : null
}

function parseOptionalInt(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null
  }
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

export function formatBytesHuman(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}K`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)}M`
}

const MAX_SCAN_ITERATIONS = 12
const MAX_UNLINK_ITERATIONS = 200
const UNLINK_BATCH_SIZE = 200
export const MAX_PURGE_KEYS = 5_000
const DEFAULT_SUBSCRIBE_ATTEMPT_TIMEOUT_MS = 2_000
const DEFAULT_SUBSCRIBE_INITIAL_BACKOFF_MS = 250
const DEFAULT_SUBSCRIBE_MAX_BACKOFF_MS = 5_000

export interface RedisLiveOptions {
  /** Pub/Sub 单次建连与订阅超时（毫秒），默认 2000ms，防止 Redis 不可达时阻塞启动 */
  readonly subscribeAttemptTimeoutMs?: number
  /** Pub/Sub 首次失败或断线重连初始退避（毫秒），默认 250ms */
  readonly subscribeInitialBackoffMs?: number
  /** Pub/Sub 重连最大退避上限（毫秒），默认 5000ms */
  readonly subscribeMaxBackoffMs?: number
}

const INCR_WITH_EXPIRE_LUA = `
local c = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
return c
`

const FILL_CACHE_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`

/** 单次 RTT 读取全局版本号、单用户版本号与权限主体缓存，由 ioredis 注册。 */
const GET_PRINCIPAL_CACHE_LUA = `
local globalVer = tonumber(redis.call('GET', KEYS[1]))
if not globalVer then
  globalVer = 0
else
  globalVer = math.floor(globalVer)
end

local userVer = tonumber(redis.call('GET', KEYS[2]))
if not userVer then
  userVer = 0
else
  userVer = math.floor(userVer)
end

local principalKey = ARGV[1] .. globalVer .. ':u' .. userVer .. ':' .. ARGV[2]
local cached = redis.call('GET', principalKey)
if not cached then
  return { principalKey, false }
end
return { principalKey, cached }
`

interface RedisWithPrincipalLua extends Redis {
  verlumaGetPrincipalCache: (
    globalVerKey: string,
    userVerKey: string,
    keyPrefix: string,
    userId: string,
  ) => Promise<readonly [string, string | null]>
}

/**
 * 精准区分「锁已被他人持有（409 `CONFLICT`）」与「底层 Redis 故障/超时/熔断/有效期校验失败（500 `INTERNAL_SERVER_ERROR`）」：
 * 实查 `redlock-universal@0.8.10`（`SimpleLock.acquire` / `LeanSimpleLock.acquire`）：
 * 上游将锁竞争、网络故障、超时、熔断器开启与有效期超限均统一包装为 `LockAcquisitionError`（相同 `code: 'LOCK_ACQUISITION_FAILED'`，无独立子类或 reason 字段），
 * 仅在 `attempts > 0` 且内层 `cause` 为普通 `Error('Lock "<key>" is already held')` 或 `Error('Lock already held')` 时表示并发锁竞争。
 */
export function isLockContentionError(cause: unknown): boolean {
  if (!(cause instanceof LockAcquisitionError)) {
    return false
  }
  if (cause.attempts <= 0) {
    return false
  }
  const inner = cause.cause
  if (!(inner instanceof Error)) {
    return false
  }
  return (
    inner.message === `Lock "${cause.key}" is already held` || inner.message === 'Lock already held'
  )
}

function mapLockAcquireError(resource: string, cause: unknown): AppError {
  return isLockContentionError(cause)
    ? appError(
        'CONFLICT',
        { resource: `分布式锁(${resource})` },
        { cause, why: `未能获取资源 ${resource} 的分布式锁`, fix: '请稍后重试' },
      )
    : mapRedisError(cause, `获取分布式锁(${resource}) 时 Redis 基础设施异常`)
}

function makeLockHelper(adapter: RedisAdapter) {
  return <A, E, R>(
    resource: string,
    options: LockOptions,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | AppError, R> =>
    Effect.gen(function* () {
      let lostByAtomicExtend = false
      const extend: RedisAdapter['atomicExtend'] = async (key, value, minTtl, newTtl) => {
        const result = await adapter.atomicExtend(key, value, minTtl, newTtl)
        lostByAtomicExtend = result.resultCode !== 1
        return result
      }
      // 上游续期信号将 Redis 故障与失锁都包装为 Error；用该锁的原子续期结果区分两者。
      const lockAdapter = new Proxy(adapter, {
        get(target, property) {
          if (property === 'atomicExtend') {
            return extend
          }
          const member: unknown = Reflect.get(target, property, target)
          return typeof member === 'function' ? member.bind(target) : member
        },
      })

      const lock = yield* Effect.try({
        try: () =>
          createLock({
            adapter: lockAdapter,
            key: `lock:${resource}`,
            ttl: options.ttlMs,
            retryAttempts: options.retryAttempts ?? 0,
            retryDelay: options.retryDelayMs ?? 50,
          }),
        catch: (cause) => mapRedisError(cause, `初始化分布式锁(${resource}) 失败`),
      })

      const maxHoldLimitMs = options.maxHoldMs
      const guardedEffect: Effect.Effect<A, E | AppError, R> =
        maxHoldLimitMs !== undefined
          ? Effect.gen(function* () {
              const boundedMs = Math.max(1, Math.trunc(maxHoldLimitMs))
              const timed = yield* effect.pipe(Effect.timeoutOption(boundedMs))
              if (Option.isNone(timed)) {
                return yield* mapRedisError(
                  new Error(`分布式锁(${resource}) 临界区超过最大持有时长 ${boundedMs}ms`),
                  `分布式锁(${resource}) 临界区执行超时（>${boundedMs}ms），已强制中断并释放锁`,
                )
              }
              return timed.value
            })
          : effect

      const services = yield* Effect.context<R>()
      const runFork = Effect.runForkWith(services)

      const toExtendError = (signal: ExtendedAbortSignal): AppError => {
        const err = lostByAtomicExtend
          ? appError(
              'CONFLICT',
              { resource: `分布式锁(${resource})` },
              {
                cause: signal.error,
                why: `分布式锁(${resource}) 在临界区执行期间已过期、接近过期或被他人接管，已强制中断临界区`,
                fix: '请稍后重试',
              },
            )
          : mapRedisError(
              signal.error ?? new Error(`分布式锁(${resource}) 自动续期失败`),
              `续期分布式锁(${resource}) 时 Redis 基础设施异常`,
            )
        runFork(
          Effect.logWarning(
            `分布式锁(${resource}) 自动续期异常，已中断临界区防失锁重入：${err.why ?? err.message}`,
          ),
        )
        return err
      }

      const exit = yield* Effect.callback<Exit.Exit<A, E | AppError>, AppError>((resume) => {
        let criticalFiber: Fiber.Fiber<A, E | AppError> | undefined
        let extensionSignal: ExtendedAbortSignal | undefined
        let cancelledByCaller = false
        const isCancelledByCaller = () => cancelledByCaller

        const runCriticalSection = (
          signal: ExtendedAbortSignal,
        ): Promise<Exit.Exit<A, E | AppError>> =>
          new Promise((resolve) => {
            extensionSignal = signal
            if (isCancelledByCaller()) {
              resolve(Exit.interrupt())
              return
            }
            if (signal.aborted) {
              resolve(Exit.fail(toExtendError(signal)))
              return
            }

            let lostLockError: AppError | undefined
            const fiber = runFork(guardedEffect)
            criticalFiber = fiber

            const onAbort = () => {
              lostLockError = toExtendError(signal)
              fiber.interruptUnsafe()
            }
            signal.addEventListener('abort', onAbort, { once: true })

            fiber.addObserver((fiberExit) => {
              signal.removeEventListener('abort', onAbort)
              criticalFiber = undefined
              resolve(
                lostLockError !== undefined
                  ? Exit.fail(lostLockError)
                  : signal.aborted
                    ? Exit.fail(toExtendError(signal))
                    : fiberExit,
              )
            })

            if (isCancelledByCaller()) {
              fiber.interruptUnsafe()
            }
          })

        const customRenewMs = options.renewIntervalMs
        const usingPromise =
          customRenewMs === undefined
            ? lock.using(runCriticalSection)
            : lock.acquire().then((handle) => {
                const clampedRenewMs = Math.max(
                  1,
                  Math.min(options.ttlMs - 1, Math.trunc(customRenewMs)),
                )
                return executeWithAutoExtension({
                  locks: [lock],
                  handles: [handle],
                  ttl: options.ttlMs,
                  routine: runCriticalSection,
                  extensionThresholdRatio: (options.ttlMs - clampedRenewMs) / options.ttlMs,
                  minExtensionInterval: 0,
                })
              })

        void usingPromise.then(
          (fiberExit) => {
            // 退出临界区后，上游仍会等待已经发出的续期请求。
            const result =
              Exit.isSuccess(fiberExit) && extensionSignal?.aborted
                ? Exit.fail(toExtendError(extensionSignal))
                : fiberExit
            resume(Effect.succeed(result))
          },
          (cause) => resume(Effect.fail(mapLockAcquireError(resource, cause))),
        )

        // 外部调用方中断时：立即中断临界区 Fiber，并等待 redlock-universal 自动停续期与释放锁
        return Effect.gen(function* () {
          cancelledByCaller = true
          if (criticalFiber !== undefined) {
            yield* Fiber.interrupt(criticalFiber)
          }
          yield* Effect.tryPromise(() => usingPromise).pipe(
            Effect.timeoutOption(2_000),
            // 忽略原因：锁释放等待失败不覆盖临界区执行结果。
            Effect.ignore,
          )
        })
      })

      return yield* exit
    })
}

export function makeCommonRedisHelpers(
  base: {
    readonly get: RedisServiceShape['get']
    readonly mget?: RedisServiceShape['mget']
    readonly getDel: RedisServiceShape['getDel']
    readonly set: RedisServiceShape['set']
    readonly fillCache: (
      key: string,
      lease: string,
      value: string,
      ttlSeconds: number,
    ) => Effect.Effect<boolean, AppError>
    readonly del: RedisServiceShape['del']
    readonly incr: RedisServiceShape['incr']
    readonly incrWithExpire: RedisServiceShape['incrWithExpire']
    readonly getPrincipalCache?: RedisServiceShape['getPrincipalCache']
    readonly ping: RedisServiceShape['ping']
    readonly infoOverview: RedisServiceShape['infoOverview']
    readonly scanKeys: RedisServiceShape['scanKeys']
    readonly unlinkByPrefix: RedisServiceShape['unlinkByPrefix']
    readonly publish: RedisServiceShape['publish']
    readonly subscribeScoped: RedisServiceShape['subscribeScoped']
    readonly rawClient?: Redis
  } & (
    | { readonly lockAdapter: RedisAdapter }
    | { readonly withLock: RedisServiceShape['withLock'] }
  ),
): RedisServiceShape {
  const getOrSetJson: RedisServiceShape['getOrSetJson'] = <T, E, R>(
    key: string,
    schema: z.ZodType<T>,
    options: CacheFillOptions,
    loader: Effect.Effect<T | null, E, R>,
  ) =>
    Effect.gen(function* () {
      const cached = yield* base.get(key)
      if (cached === NULL_CACHE_VALUE) {
        return null
      }
      const pending = options.canStore && cached?.startsWith('loading:') ? cached : undefined
      if (cached !== null && !pending) {
        const parsedJson = yield* Effect.try(() => JSON.parse(cached) as unknown).pipe(
          Effect.option,
        )
        if (Option.isSome(parsedJson)) {
          const validated = schema.safeParse(parsedJson.value)
          if (validated.success) {
            return validated.data
          }
        }
        if (!options.canStore) {
          // 忽略原因：脏键清除失败仍须回源，不能返回未校验值。
          yield* base.del(key).pipe(Effect.ignore)
        }
      }

      // 仅在可失效缓存未命中时占用原键。删除键也会撤销其他实例的回填资格。
      // 多实例并发回源共用凭证，先完成的一方写入，避免轮流覆盖占位导致持续未命中。
      if (options.canStore?.() === false) {
        return yield* loader
      }
      const lease = pending ?? (options.canStore ? `loading:${randomUUID()}` : undefined)
      if (lease && !pending) {
        yield* base.set(key, lease, 30)
      }
      const loaded = yield* loader
      if (options.canStore?.() === false) {
        return loaded
      }
      const value = loaded === null ? NULL_CACHE_VALUE : JSON.stringify(loaded)
      const ttl =
        loaded === null
          ? (options.nullTtlSeconds ?? DEFAULT_NULL_CACHE_TTL_SECONDS)
          : options.ttlSeconds
      if (!lease) {
        yield* base.set(key, value, ttl)
      } else if (!(yield* base.fillCache(key, lease, value, ttl))) {
        options.onLeaseLost?.()
      }
      return loaded
    })

  const getAuthzVersion: RedisServiceShape['getAuthzVersion'] = (scope) =>
    Effect.gen(function* () {
      const raw = yield* base.get(authzVersionKey(scope))
      return parseAuthzVersion(raw)
    })

  const fallbackGetPrincipalCache: RedisServiceShape['getPrincipalCache'] = (userId, scope) =>
    Effect.gen(function* () {
      const globalVer = parseAuthzVersion(yield* base.get(authzVersionKey(scope)))
      const userVer = parseAuthzVersion(yield* base.get(userAuthzVersionKey(userId, scope)))
      const key = buildPrincipalCacheKey(globalVer, userId, userVer, scope)
      const raw = yield* base.get(key)
      return { key, raw }
    })

  return RedisService.of({
    get: base.get,
    mget:
      base.mget ??
      ((...keys) =>
        keys.length === 0 ? Effect.succeed([]) : Effect.forEach(keys, (key) => base.get(key))),
    getDel: base.getDel,
    set: base.set,
    del: base.del,
    incr: base.incr,
    incrWithExpire: base.incrWithExpire,
    getAuthzVersion,
    bumpAuthzVersion: (scope) => base.incr(authzVersionKey(scope)),
    bumpUserAuthzVersion: (userId, scope) => base.incr(userAuthzVersionKey(userId, scope)),
    getPrincipalCache: base.getPrincipalCache ?? fallbackGetPrincipalCache,
    ping: base.ping,
    infoOverview: base.infoOverview,
    scanKeys: base.scanKeys,
    unlinkByPrefix: base.unlinkByPrefix,
    publish: base.publish,
    subscribeScoped: base.subscribeScoped,
    ...(base.rawClient !== undefined ? { rawClient: base.rawClient } : {}),
    getOrSetJson,
    withLock: 'withLock' in base ? base.withLock : makeLockHelper(base.lockAdapter),
  })
}

export const registerRedisHealthIfAvailable = (ping: Effect.Effect<string, AppError>) =>
  Effect.gen(function* () {
    const maybeHealth = yield* Effect.serviceOption(HealthRegistry)
    if (Option.isSome(maybeHealth)) {
      yield* maybeHealth.value.registerScoped({
        name: 'redis',
        timeoutMs: 2_000,
        check: ping.pipe(Effect.asVoid),
      })
    }
  })

/**
 * 统一 Redis 缓存与分布式锁服务（`ioredis` + `redlock-universal` 单文件严格隔离边界）。
 */
export class RedisService extends Context.Service<RedisService, RedisServiceShape>()(
  '@verluma/api/RedisService',
) {
  static layerLive(redisUrl: string, options?: RedisLiveOptions) {
    const attemptTimeoutMs = Math.max(
      50,
      options?.subscribeAttemptTimeoutMs ?? DEFAULT_SUBSCRIBE_ATTEMPT_TIMEOUT_MS,
    )
    const initialBackoffMs = Math.max(
      10,
      options?.subscribeInitialBackoffMs ?? DEFAULT_SUBSCRIBE_INITIAL_BACKOFF_MS,
    )
    const maxBackoffMs = Math.max(
      initialBackoffMs,
      options?.subscribeMaxBackoffMs ?? DEFAULT_SUBSCRIBE_MAX_BACKOFF_MS,
    )

    return Layer.effect(
      RedisService,
      Effect.gen(function* () {
        let layerClosed = false
        const client = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const redis = new Redis(redisUrl, {
              lazyConnect: true,
              maxRetriesPerRequest: 3,
            })
            // 显式监听 error 事件，避免 Redis 瞬断触发 Node Unhandled 'error' event 崩溃进程
            redis.on('error', () => {
              // 具体业务操作会由 tryPromise 捕获并上报宽事件，此处兜底防止进程闪退
            })
            // 预注册单 RTT 权限主体缓存读取 Lua 脚本（底层自动使用 EVALSHA）
            redis.defineCommand('verlumaGetPrincipalCache', {
              numberOfKeys: 2,
              lua: GET_PRINCIPAL_CACHE_LUA,
            })
            return redis
          }),
          (redis) =>
            Effect.gen(function* () {
              layerClosed = true
              // 优雅停机退出时为 quit() 加 2s 超时保护，失败或超时后强制 disconnect 防止卡死
              const quitResult = yield* Effect.tryPromise(() => redis.quit()).pipe(
                Effect.timeoutOption(2_000),
                Effect.option,
              )
              if (Option.isNone(quitResult) || Option.isNone(quitResult.value)) {
                yield* Effect.sync(() => {
                  redis.disconnect()
                })
              }
              // 忽略原因：停机时关闭连接的异常不覆盖退出原因。
            }).pipe(Effect.ignoreCause),
        )

        const ping = Effect.tryPromise({
          try: () => client.ping(),
          catch: (cause) => mapRedisError(cause, 'Redis PING 失败'),
        })

        yield* registerRedisHealthIfAvailable(ping)

        const service = makeCommonRedisHelpers({
          get: (key) =>
            Effect.tryPromise({
              try: () => client.get(key),
              catch: (cause) =>
                mapRedisError(cause, `Redis GET(${redactRedisKeyForLog(key)}) 失败`),
            }),
          mget: (...keys) =>
            Effect.tryPromise({
              try: () => (keys.length === 0 ? Promise.resolve([]) : client.mget(...keys)),
              catch: (cause) => mapRedisError(cause, 'Redis MGET 失败'),
            }),
          getDel: (key) =>
            Effect.tryPromise({
              try: () => client.getdel(key),
              catch: (cause) =>
                mapRedisError(cause, `Redis GETDEL(${redactRedisKeyForLog(key)}) 失败`),
            }),
          set: (key, value, ttlSeconds) =>
            Effect.tryPromise({
              try: async () => {
                if (ttlSeconds !== undefined) {
                  await client.set(key, value, 'EX', ttlSeconds)
                } else {
                  await client.set(key, value)
                }
              },
              catch: (cause) =>
                mapRedisError(cause, `Redis SET(${redactRedisKeyForLog(key)}) 失败`),
            }),
          fillCache: (key, lease, value, ttl) =>
            Effect.tryPromise({
              try: async () => (await client.eval(FILL_CACHE_LUA, 1, key, lease, value, ttl)) === 1,
              catch: (cause) => mapRedisError(cause, 'Redis 缓存回填失败'),
            }),
          del: (...keys) =>
            Effect.tryPromise({
              try: () => (keys.length === 0 ? Promise.resolve(0) : client.del(...keys)),
              catch: (cause) => mapRedisError(cause, 'Redis DEL 失败'),
            }),
          incr: (key) =>
            Effect.tryPromise({
              try: () => client.incr(key),
              catch: (cause) =>
                mapRedisError(cause, `Redis INCR(${redactRedisKeyForLog(key)}) 失败`),
            }),
          incrWithExpire: (key, ttlSeconds) =>
            Effect.tryPromise({
              try: async () => {
                const raw = await client.eval(INCR_WITH_EXPIRE_LUA, 1, key, String(ttlSeconds))
                const parsed = typeof raw === 'number' ? raw : Number(raw)
                return Number.isFinite(parsed) ? parsed : 0
              },
              catch: (cause) =>
                mapRedisError(cause, `Redis INCR+EXPIRE(${redactRedisKeyForLog(key)}) 失败`),
            }),
          getPrincipalCache: (userId, scope) =>
            Effect.tryPromise({
              try: async () => {
                const luaClient = client as RedisWithPrincipalLua
                const [key, raw] = await luaClient.verlumaGetPrincipalCache(
                  authzVersionKey(scope),
                  userAuthzVersionKey(userId, scope),
                  principalCacheKeyPrefix(scope),
                  userId,
                )
                return {
                  key,
                  raw: typeof raw === 'string' ? raw : null,
                }
              },
              catch: (cause) =>
                mapRedisError(cause, `Redis Lua GET principal cache(${userId}) 失败`),
            }),
          ping,
          infoOverview: () =>
            Effect.tryPromise({
              try: async () => {
                const [serverRaw, memoryRaw, statsRaw, totalKeys] = await Promise.all([
                  client.info('server'),
                  client.info('memory'),
                  client.info('stats'),
                  client.dbsize(),
                ])
                const server = parseRedisInfoMap(serverRaw)
                const memory = parseRedisInfoMap(memoryRaw)
                const stats = parseRedisInfoMap(statsRaw)
                return {
                  mode: 'redis' as const,
                  connected: true,
                  redisVersion: resolveCacheServerVersion(server),
                  usedMemoryBytes: parseOptionalInt(memory.get('used_memory')),
                  usedMemoryHuman: memory.get('used_memory_human') ?? null,
                  totalKeys: Math.max(0, Number(totalKeys) || 0),
                  keyspaceHits: parseOptionalInt(stats.get('keyspace_hits')),
                  keyspaceMisses: parseOptionalInt(stats.get('keyspace_misses')),
                }
              },
              catch: (cause) => mapRedisError(cause, '读取 Redis INFO 概览失败'),
            }),
          scanKeys: (options) =>
            Effect.gen(function* () {
              const prefix = options.prefix
              if (prefix.length === 0) {
                return yield* appError('UNPROCESSABLE_ENTITY', {
                  reason: '缓存键扫描必须指定非空受控命名空间前缀',
                })
              }
              const limit = Math.min(100, Math.max(1, options.limit ?? 30))
              const keywordLower = options.keyword?.trim().toLowerCase() ?? ''
              const matchPattern = `${escapeRedisGlob(prefix)}*`

              return yield* Effect.tryPromise({
                try: async () => {
                  const [initialCursor = '0', initialOffset] = (options.cursor || '0').split(':')
                  let cursor = initialCursor
                  let batchOffset = Number(initialOffset ?? 0)
                  if (!Number.isSafeInteger(batchOffset) || batchOffset < 0) {
                    batchOffset = 0
                  }
                  const collectedKeys: string[] = []
                  const seen = new Set<string>()
                  let scannedCount = 0

                  for (let round = 0; round < MAX_SCAN_ITERATIONS; round += 1) {
                    // oxlint-disable-next-line no-await-in-loop
                    const [nextCursor, batch] = await client.scan(
                      cursor,
                      'MATCH',
                      matchPattern,
                      'COUNT',
                      100,
                    )
                    scannedCount += batch.length
                    for (let index = batchOffset; index < batch.length; index += 1) {
                      const key = batch[index]!
                      if (!key.startsWith(prefix) || seen.has(key)) {
                        continue
                      }
                      if (keywordLower.length > 0 && !key.toLowerCase().includes(keywordLower)) {
                        continue
                      }
                      seen.add(key)
                      collectedKeys.push(key)
                      if (collectedKeys.length >= limit) {
                        batchOffset = index + 1
                        break
                      }
                    }
                    // SCAN 的游标指向下一批；本批还有键时续读原批次，游标不携带键名。
                    if (collectedKeys.length >= limit && batchOffset < batch.length) {
                      cursor = `${cursor}:${batchOffset}`
                      break
                    }
                    cursor = nextCursor
                    batchOffset = 0
                    if (cursor === '0' || collectedKeys.length >= limit) {
                      break
                    }
                  }

                  if (collectedKeys.length === 0) {
                    return {
                      items: [],
                      nextCursor: cursor === '0' ? null : cursor,
                      hasMore: cursor !== '0',
                      scannedCount,
                    }
                  }

                  // 单次 pipeline 仅读取元数据（TYPE / TTL / MEMORY USAGE），绝不拉取任何原始 value
                  const pipeline = client.pipeline()
                  for (const key of collectedKeys) {
                    pipeline.type(key)
                    pipeline.ttl(key)
                    pipeline.call('MEMORY', 'USAGE', key)
                  }
                  const results = (await pipeline.exec()) ?? []
                  const items: RedisScannedKeyEntry[] = collectedKeys.map((key, index) => {
                    const typeRes = results[index * 3]
                    const ttlRes = results[index * 3 + 1]
                    const memRes = results[index * 3 + 2]
                    const keyType =
                      typeRes && typeRes[0] === null && typeof typeRes[1] === 'string'
                        ? typeRes[1]
                        : 'unknown'
                    const ttlSeconds =
                      ttlRes && ttlRes[0] === null && typeof ttlRes[1] === 'number' ? ttlRes[1] : -2
                    const sizeBytes =
                      memRes && memRes[0] === null && typeof memRes[1] === 'number'
                        ? Math.max(0, Math.trunc(memRes[1]))
                        : null
                    return { key, type: keyType, ttlSeconds, sizeBytes }
                  })

                  return {
                    items,
                    nextCursor: cursor === '0' ? null : cursor,
                    hasMore: cursor !== '0',
                    scannedCount,
                  }
                },
                catch: (cause) => mapRedisError(cause, `Redis SCAN(${prefix}) 失败`),
              })
            }),
          unlinkByPrefix: (prefix, rawMaxKeys = 1_000) =>
            Effect.gen(function* () {
              if (prefix.trim().length === 0) {
                return yield* appError('UNPROCESSABLE_ENTITY', {
                  reason: '按前缀清理缓存必须指定非空受控前缀，禁止全库清理',
                })
              }
              const maxKeys = Math.min(MAX_PURGE_KEYS, Math.max(1, Math.trunc(rawMaxKeys)))
              const matchPattern = `${escapeRedisGlob(prefix)}*`

              return yield* Effect.tryPromise({
                try: async () => {
                  let cursor = '0'
                  let deletedCount = 0
                  let truncated = false

                  for (let round = 0; round < MAX_UNLINK_ITERATIONS; round += 1) {
                    // oxlint-disable-next-line no-await-in-loop
                    const [nextCursor, batch] = await client.scan(
                      cursor,
                      'MATCH',
                      matchPattern,
                      'COUNT',
                      UNLINK_BATCH_SIZE,
                    )
                    cursor = nextCursor
                    const matched = batch.filter((key) => key.startsWith(prefix))
                    if (matched.length > 0) {
                      const remaining = maxKeys - deletedCount
                      if (matched.length > remaining) {
                        const slice = matched.slice(0, remaining)
                        if (slice.length > 0) {
                          // oxlint-disable-next-line no-await-in-loop
                          deletedCount += await client.unlink(...slice)
                        }
                        truncated = true
                        break
                      }
                      // oxlint-disable-next-line no-await-in-loop
                      deletedCount += await client.unlink(...matched)
                    }
                    if (cursor === '0') {
                      break
                    }
                    if (deletedCount >= maxKeys) {
                      truncated = true
                      break
                    }
                  }

                  return { deletedCount, truncated: truncated || cursor !== '0' }
                },
                catch: (cause) => mapRedisError(cause, `Redis UNLINK(${prefix}) 失败`),
              })
            }),
          publish: (channel, message) =>
            Effect.tryPromise({
              try: () => client.publish(channel, message),
              catch: (cause) => mapRedisError(cause, `Redis PUBLISH(${channel}) 失败`),
            }),
          subscribeScoped: (channel, onMessage, onSubscribed) =>
            Effect.gen(function* () {
              const services = yield* Effect.context()
              const runFork = Effect.runForkWith(services)
              let stopped = false

              const releaseSubscriber = (sub: Redis) =>
                Effect.gen(function* () {
                  stopped = true
                  if (sub.status === 'ready') {
                    yield* Effect.tryPromise(() => sub.unsubscribe(channel)).pipe(
                      Effect.timeoutOption(1_000),
                      // 忽略原因：取消订阅失败仍要继续关闭连接。
                      Effect.ignore,
                    )
                    yield* Effect.tryPromise(() => sub.quit()).pipe(
                      Effect.timeoutOption(2_000),
                      // 忽略原因：正常退出失败后继续强制断开。
                      Effect.ignore,
                    )
                  }
                  yield* Effect.sync(() => {
                    if (sub.status !== 'end') {
                      sub.disconnect()
                    }
                    sub.removeAllListeners()
                  })
                  // 忽略原因：最终断连失败不覆盖停机原因。
                }).pipe(Effect.ignoreCause)

              const sub = yield* Effect.acquireRelease(
                Effect.sync(() => {
                  const dup = client.duplicate({
                    lazyConnect: true,
                    connectTimeout: attemptTimeoutMs,
                    // TCP 建连后仍可能等不到订阅回执。ioredis 仅在有待回复命令时计时。
                    socketTimeout: attemptTimeoutMs,
                    autoResubscribe: false,
                    autoResendUnfulfilledCommands: false,
                    maxRetriesPerRequest: null,
                    enableOfflineQueue: true,
                    retryStrategy: (times: number) => {
                      if (stopped || layerClosed) {
                        return null
                      }
                      return Math.min(maxBackoffMs, initialBackoffMs * 2 ** Math.min(30, times - 1))
                    },
                  })
                  dup.on('error', () => {
                    // 订阅连接瞬断兜底，避免触发 Node Unhandled 'error' event 崩溃进程
                  })
                  // 每次建连均等待本次 SUBSCRIBE 回执，再复核断线期间可能已撤销的会话。
                  let subscribed = false
                  let generation = 0
                  const confirmSubscription = () => {
                    if (!subscribed) {
                      try {
                        onSubscribed?.()
                        subscribed = true
                      } catch {
                        runFork(Effect.logWarning('Redis Pub/Sub 订阅确认回调失败，等待再次确认'))
                      }
                    }
                    return subscribed
                  }
                  dup.on('close', () => {
                    subscribed = false
                    generation += 1
                  })
                  dup.on('ready', () => {
                    if (stopped || layerClosed) {
                      return
                    }
                    const current = generation
                    void dup.subscribe(channel).then(
                      () => {
                        if (stopped || layerClosed || current !== generation) {
                          return
                        }
                        confirmSubscription()
                      },
                      () => {
                        if (!stopped && !layerClosed && current === generation) {
                          dup.disconnect(true)
                        }
                      },
                    )
                  })
                  dup.on('reconnecting', (delayMs: number) => {
                    if (stopped || layerClosed) {
                      return
                    }
                    runFork(
                      Effect.logWarning(
                        `Redis Pub/Sub 订阅(${channel})连接已断开，将在 ${delayMs}ms 后自动重连并补订频道`,
                      ),
                    )
                  })
                  dup.on('message', (receivedChannel: string, message: string) => {
                    if (
                      !stopped &&
                      !layerClosed &&
                      dup.status === 'ready' &&
                      receivedChannel === channel &&
                      // 同一次 TCP 读取可包含订阅回执和首条消息，必须同步确认后再投递。
                      confirmSubscription()
                    ) {
                      try {
                        onMessage(message)
                      } catch {
                        runFork(Effect.logWarning('Redis Pub/Sub 消息回调失败，已跳过本条消息'))
                      }
                    }
                  })
                  return dup
                }),
                releaseSubscriber,
              )

              // 绑定调用方 Scope 在后台异步发起初始建连与订阅，绝不阻塞 Layer 构建与 SIGTERM 停机；
              // 初始不可达时由 retryStrategy 接管退避重连，ready 事件负责补订。
              // 忽略原因：初始连接失败由重连策略和 ready 事件恢复订阅。
              yield* Effect.forkScoped(Effect.tryPromise(() => sub.connect()).pipe(Effect.ignore))
            }),
          rawClient: client,
          lockAdapter: new IoredisAdapter(client),
        })
        // 在真实适配器统一检查，组合操作（例如缓存回源和加锁）也必须在事务外启动。
        const outsideTx = assertOutsideTransaction('Redis')
        const guard =
          <Args extends readonly unknown[], A, E, R>(
            fn: (...args: Args) => Effect.Effect<A, E, R>,
          ) =>
          (...args: Args) =>
            Effect.andThen(outsideTx, () => fn(...args))
        return RedisService.of({
          rawClient: client,
          ping: Effect.andThen(outsideTx, service.ping),
          get: guard(service.get),
          mget: guard(service.mget),
          getDel: guard(service.getDel),
          set: guard(service.set),
          del: guard(service.del),
          incr: guard(service.incr),
          incrWithExpire: guard(service.incrWithExpire),
          getAuthzVersion: guard(service.getAuthzVersion),
          bumpAuthzVersion: guard(service.bumpAuthzVersion),
          bumpUserAuthzVersion: guard(service.bumpUserAuthzVersion),
          getPrincipalCache: guard(service.getPrincipalCache),
          infoOverview: guard(service.infoOverview),
          scanKeys: guard(service.scanKeys),
          unlinkByPrefix: guard(service.unlinkByPrefix),
          publish: guard(service.publish),
          subscribeScoped: guard(service.subscribeScoped),
          getOrSetJson: guard(service.getOrSetJson),
          withLock: guard(service.withLock),
        })
      }),
    )
  }
}
