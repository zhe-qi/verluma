import { type SecondaryStorage } from 'better-auth'
import { APIError } from 'better-auth/api'
import { Clock, Context, Effect, Layer, Option } from 'effect'

import { appError, type AppError } from '#shared/errors'

import { authRequestContext, type AuthRequestState } from './auth-hooks.ts'
import { postgresSessions } from './postgres-sessions.ts'
import { RedisService, type RedisServiceShape } from './redis.layer.ts'
import { parseSessionExpiry } from './session-expiry.ts'

const SESSION_KEY_PREFIX = 'session:'
const SESSION_ID_INDEX_PREFIX = 'session:id:'
const ACTIVE_SESSIONS_PREFIX = 'active-sessions:'
const REVOKED_BEFORE_PREFIX = 'revoked-sessions-before:'
const SESSION_EPOCH_PREFIX = 'session-epoch:'
const DBSC_KEY_PREFIX = 'dbsc:session:'
const AUTH_RATELIMIT_PREFIX = 'ratelimit:auth:'

const BETTER_AUTH_ACTIVE_SESSIONS_PREFIX = 'active-sessions-'
const BETTER_AUTH_REVOKED_BEFORE_PREFIX = 'revoked-sessions-before-'
const BETTER_AUTH_VERIFICATION_PREFIX = 'verification:'

const DEFAULT_SESSION_EXPIRATION_SECONDS = 7 * 24 * 60 * 60
const MIN_REVOKED_BEFORE_TTL_SECONDS = 86_400

/** 原子移除用户活跃会话 ZSET 指定 token 并清理过期成员、同步 TTL */
const ZREM_ACTIVE_SESSION_LUA = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[2]))
local maxEntry = redis.call('ZREVRANGE', KEYS[1], 0, 0, 'WITHSCORES')
if #maxEntry >= 2 then
  local maxExp = tonumber(maxEntry[2])
  local ttl = math.max(1, math.ceil((maxExp - tonumber(ARGV[2])) / 1000))
  redis.call('EXPIRE', KEYS[1], ttl)
else
  redis.call('DEL', KEYS[1])
end
return 1
`

/**
 * 创建须通过吊销水位和登录代次检查。续期和用户快照刷新只能更新仍属于同一会话的键。
 * 主键、反向索引、DBSC 与活跃集合一起提交，避免吊销后在另一条命令中补回 ZSET 成员。
 */
const SET_SESSION_PRESERVE_DBSC_LUA = `
local payload, ttl, token, id, userId = ARGV[1], tonumber(ARGV[2]), ARGV[3], ARGV[4], ARGV[5]
local createdAt, expiresAt, now = tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
local revokedBefore = tonumber(redis.call('GET', KEYS[4]) or '0')
if not revokedBefore or createdAt < revokedBefore or expiresAt <= now then
  return 0
end
local oldToken
local bound = redis.call('EXISTS', KEYS[3]) == 1
if ARGV[9] == 'create' then
  if (redis.call('GET', KEYS[6]) or '0') ~= ARGV[10] or redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then
    return 0
  end
  if ARGV[11] ~= '' then
    oldToken = redis.call('GET', KEYS[7])
    if not oldToken then return 0 end
    local raw = redis.call('GET', ARGV[12] .. oldToken)
    local exp = tonumber(redis.call('ZSCORE', KEYS[5], oldToken))
    if not raw or not exp or exp <= now then return 0 end
    local ok, previous = pcall(cjson.decode, raw)
    if not ok or type(previous) ~= 'table' or type(previous.session) ~= 'table' then return 0 end
    local s = previous.session
    if s.id ~= ARGV[11] or s.userId ~= userId or s.token ~= oldToken then return 0 end
  end
else
  local raw = redis.call('GET', KEYS[1])
  if not raw or redis.call('GET', KEYS[2]) ~= token then
    return 0
  end
  local ok, previous = pcall(cjson.decode, raw)
  if not ok or type(previous) ~= 'table' or type(previous.session) ~= 'table' then
    return 0
  end
  local s = previous.session
  if s.id ~= id or s.userId ~= userId or s.token ~= token then
    return 0
  end
  bound = bound or s.deviceBound == true
end
if bound then
  local decoded = cjson.decode(payload)
  decoded.session.deviceBound = true
  payload = cjson.encode(decoded)
  redis.call('EXPIRE', KEYS[3], ttl)
end
redis.call('SET', KEYS[1], payload, 'EX', ttl)
redis.call('SET', KEYS[2], token, 'EX', ttl)
redis.call('ZADD', KEYS[5], expiresAt, token)
if oldToken then
  redis.call('DEL', KEYS[7], KEYS[8], ARGV[12] .. oldToken)
  redis.call('ZREM', KEYS[5], oldToken)
end
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
local maxEntry = redis.call('ZREVRANGE', KEYS[5], 0, 0, 'WITHSCORES')
redis.call('EXPIRE', KEYS[5], math.ceil((tonumber(maxEntry[2]) - now) / 1000))
return 1
`

/**
 * 原子完成 DBSC 首次设备绑定：
 * 1. 拒绝重复绑定（`EXISTS dbsc:session:{id}`）；
 * 2. 校验 `session:id:{id}` 与 `session:{token}` 仍存活且未过期（防止已吊销会话复活）；
 * 3. 在同一脚本内写回 `deviceBound = true`（保留原 `PTTL`）并写入 `dbsc:session:{id}`。
 */
const BIND_DEVICE_ATOMIC_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
local token = redis.call('GET', KEYS[1])
if not token then
  return 0
end
local sessionKey = ARGV[2] .. token
local raw = redis.call('GET', sessionKey)
if not raw then
  return 0
end
local pttl = redis.call('PTTL', sessionKey)
if pttl <= 0 then
  return 0
end
local ok, decoded = pcall(cjson.decode, raw)
if not ok or type(decoded) ~= 'table' or type(decoded.session) ~= 'table' then
  return 0
end
decoded.session.deviceBound = true
local encoded = cjson.encode(decoded)
local dbscTtl = math.max(1, math.ceil(pttl / 1000))
redis.call('SET', sessionKey, encoded, 'PX', pttl)
redis.call('HSET', KEYS[2], 'publicKey', ARGV[1], 'refreshSlot', '0')
redis.call('EXPIRE', KEYS[2], dbscTtl)
return 1
`

const ADVANCE_REFRESH_SLOT_LUA = `
local cur = redis.call('HGET', KEYS[1], 'refreshSlot')
if not cur then
  return 0
end
local curNum = tonumber(cur)
local nextNum = tonumber(ARGV[1])
if not curNum or not nextNum or curNum >= nextNum then
  return 0
end
redis.call('HSET', KEYS[1], 'refreshSlot', ARGV[1])
return 1
`

interface StoredSessionData {
  readonly id: string
  readonly userId: string
  readonly token: string
  readonly ipAddress: string | null
  readonly userAgent: string | null
  readonly deviceBound: boolean
  readonly expiresAt: Temporal.Instant
  readonly createdAt: Temporal.Instant
  readonly updatedAt: Temporal.Instant
}

interface StoredSessionRecord {
  readonly session: StoredSessionData
  readonly user: Record<string, unknown>
}

interface DeviceBindingRecord {
  readonly publicKey: string
  readonly refreshSlot: number
}

export interface SessionOverlayEntry {
  readonly kind: 'set' | 'delete'
  readonly value?: string
  readonly ttl?: number
}

type SessionIdentity = Pick<StoredSessionData, 'id' | 'userId' | 'token'>
type CreationScope = AuthRequestState | ReadonlyMap<string, SessionOverlayEntry>
type SessionCreation = SessionIdentity & { readonly epoch: number; readonly previousId?: string }

interface ActiveSessionReference {
  readonly token: string
  readonly expiresAt: number
}

interface SeedSessionInput {
  readonly id: string
  readonly userId: string
  readonly token: string
  readonly expiresAt: Temporal.Instant
  readonly createdAt?: Temporal.Instant
  readonly updatedAt?: Temporal.Instant
  readonly ipAddress?: string | null
  readonly userAgent?: string | null
  readonly deviceBound?: boolean
  readonly user?: Record<string, unknown>
}

export interface SessionStoreShape {
  readonly secondaryStorage: SecondaryStorage
  readonly markSessionCreation: (
    state: AuthRequestState,
    session: SessionIdentity,
    epoch: number,
  ) => void
  readonly flushOverlay: (overlay: ReadonlyMap<string, SessionOverlayEntry>) => Promise<void>
  readonly listUserSessions: (
    userId: string,
  ) => Effect.Effect<readonly StoredSessionRecord[], AppError>
  readonly findSessionById: (
    sessionId: string,
  ) => Effect.Effect<StoredSessionRecord | null, AppError>
  readonly findSessionByToken: (
    token: string,
  ) => Effect.Effect<StoredSessionRecord | null, AppError>
  readonly hasActiveSession: (sessionId: string, userId: string) => Effect.Effect<boolean, AppError>
  readonly getUserEpoch: (userId: string) => Effect.Effect<number, AppError>
  readonly bumpUserEpoch: (userId: string) => Effect.Effect<number, AppError>
  readonly revokeSessionById: (
    sessionId: string,
    expectedUserId?: string,
  ) => Effect.Effect<StoredSessionRecord | null, AppError>
  readonly revokeUserSessions: (
    userId: string,
    options?: { readonly keepSessionId?: string | null },
  ) => Effect.Effect<readonly string[], AppError>
  readonly revokeUsersSessions: (userIds: readonly string[]) => Effect.Effect<void, AppError>
  readonly bindDevice: (
    sessionId: string,
    publicKey: string,
    ttlSeconds: number,
  ) => Effect.Effect<boolean, AppError>
  readonly getDeviceBinding: (
    sessionId: string,
  ) => Effect.Effect<DeviceBindingRecord | null, AppError>
  readonly advanceDeviceRefreshSlot: (
    sessionId: string,
    slot: number,
  ) => Effect.Effect<boolean, AppError>
  readonly seedSession: (input: SeedSessionInput) => Effect.Effect<void, AppError>
}

function activeSessionsKey(userId: string): string {
  return `${ACTIVE_SESSIONS_PREFIX}${userId}`
}

function sessionTokenKey(token: string): string {
  return `${SESSION_KEY_PREFIX}${token}`
}

function sessionIdIndexKey(sessionId: string): string {
  return `${SESSION_ID_INDEX_PREFIX}${sessionId}`
}

function revokedBeforeKey(userId: string): string {
  return `${REVOKED_BEFORE_PREFIX}${userId}`
}

function sessionEpochKey(userId: string): string {
  return `${SESSION_EPOCH_PREFIX}${userId}`
}

function dbscSessionKey(sessionId: string): string {
  return `${DBSC_KEY_PREFIX}${sessionId}`
}

function authRateLimitKey(rawKey: string): string {
  return `${AUTH_RATELIMIT_PREFIX}${rawKey}`
}

function isSessionTokenKey(mappedKey: string): boolean {
  return mappedKey.startsWith(SESSION_KEY_PREFIX) && !mappedKey.startsWith(SESSION_ID_INDEX_PREFIX)
}

type MappedSecondaryKey =
  | { readonly kind: 'verification' }
  | { readonly kind: 'active_sessions'; readonly userId: string; readonly key: string }
  | { readonly kind: 'revoked_before'; readonly userId: string; readonly key: string }
  | { readonly kind: 'session'; readonly token: string; readonly key: string }

/**
 * 显式白名单映射 Better Auth `secondaryStorage` 键名，绝不透传外部含 `:` 键名：
 * - `verification:*`：跳过 Redis 镜像，以 PG `verification` 表作为唯一权威存储；
 * - `active-sessions-{userId}` → `active-sessions:{userId}`（原子 ZSET）；
 * - `revoked-sessions-before-{userId}` → `revoked-sessions-before:{userId}`；
 * - 其余键一律强制归入 `session:{rawKey}`，阻断未认证 Bearer 穿透 `dbsc:` / `authz:` 等命名空间。
 */
function classifySecondaryStorageKey(rawKey: string): MappedSecondaryKey {
  if (rawKey.startsWith(BETTER_AUTH_VERIFICATION_PREFIX)) {
    return { kind: 'verification' }
  }
  if (rawKey.startsWith(BETTER_AUTH_ACTIVE_SESSIONS_PREFIX)) {
    const userId = rawKey.slice(BETTER_AUTH_ACTIVE_SESSIONS_PREFIX.length)
    return { kind: 'active_sessions', userId, key: activeSessionsKey(userId) }
  }
  if (rawKey.startsWith(BETTER_AUTH_REVOKED_BEFORE_PREFIX)) {
    const userId = rawKey.slice(BETTER_AUTH_REVOKED_BEFORE_PREFIX.length)
    return { kind: 'revoked_before', userId, key: revokedBeforeKey(userId) }
  }
  return { kind: 'session', token: rawKey, key: sessionTokenKey(rawKey) }
}

function normalizeOptionalText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return null
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function parseStoredSessionRecord(raw: string | null): StoredSessionRecord | null {
  if (!raw) {
    return null
  }
  const parsed = parseJsonSafe(raw)
  if (!parsed || typeof parsed !== 'object') {
    return null
  }
  const obj = parsed as { readonly session?: unknown; readonly user?: unknown }
  if (!obj.session || typeof obj.session !== 'object') {
    return null
  }
  const s = obj.session as Record<string, unknown>
  const id = typeof s.id === 'string' && s.id.trim().length > 0 ? s.id : null
  const userId = typeof s.userId === 'string' && s.userId.trim().length > 0 ? s.userId : null
  const token = typeof s.token === 'string' && s.token.trim().length > 0 ? s.token : null
  const expiresAt = parseSessionExpiry(s.expiresAt)
  if (!id || !userId || !token || !expiresAt) {
    return null
  }
  const createdAt = parseSessionExpiry(s.createdAt)
  if (!createdAt) {
    return null
  }
  const updatedAt = parseSessionExpiry(s.updatedAt) ?? createdAt
  const user =
    obj.user && typeof obj.user === 'object' && !Array.isArray(obj.user)
      ? (obj.user as Record<string, unknown>)
      : {}

  return {
    session: {
      id,
      userId,
      token,
      ipAddress: normalizeOptionalText(s.ipAddress, 128),
      userAgent: normalizeOptionalText(s.userAgent, 512),
      deviceBound: s.deviceBound === true,
      expiresAt,
      createdAt,
      updatedAt,
    },
    user,
  }
}

function parseNonNegativeInt(raw: string | null): number {
  if (!raw) {
    return 0
  }
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

function ttlSecondsFrom(expiresAtMs: number, nowMs: number): number {
  if (expiresAtMs <= nowMs) {
    return 0
  }
  return Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1_000))
}

function sanitizeLuaErrorCause(cause: unknown): unknown {
  if (!(cause instanceof Error)) {
    return cause
  }
  const sanitized = new Error(cause.message)
  sanitized.name = cause.name
  return sanitized
}

/** 构建内存键值后端（供未注入 `RedisService` 的非生产单测兜底使用） */
function makeMemoryKv(clock: Clock.Clock) {
  const store = new Map<string, { value: string; expiresAtMs?: number }>()
  const nowMillis = () => clock.currentTimeMillisUnsafe()

  const getEntry = (key: string) => {
    const entry = store.get(key)
    if (!entry) {
      return undefined
    }
    if (entry.expiresAtMs !== undefined && nowMillis() >= entry.expiresAtMs) {
      store.delete(key)
      return undefined
    }
    return entry
  }

  return {
    get: (key: string) => Effect.sync(() => getEntry(key)?.value ?? null),
    mget: (...keys: readonly string[]) =>
      Effect.sync(() => keys.map((key) => getEntry(key)?.value ?? null)),
    getDel: (key: string) =>
      Effect.sync(() => {
        const entry = getEntry(key)
        if (!entry) {
          return null
        }
        store.delete(key)
        return entry.value
      }),
    set: (key: string, value: string, ttlSeconds?: number) =>
      Effect.sync(() => {
        store.set(key, {
          value,
          ...(ttlSeconds !== undefined
            ? { expiresAtMs: nowMillis() + Math.max(0, ttlSeconds) * 1_000 }
            : {}),
        })
      }),
    del: (...keys: readonly string[]) =>
      Effect.sync(() => {
        let deleted = 0
        for (const key of keys) {
          if (store.delete(key)) {
            deleted += 1
          }
        }
        return deleted
      }),
    incr: (key: string) =>
      Effect.sync(() => {
        const entry = getEntry(key)
        const next = (entry ? Number.parseInt(entry.value, 10) || 0 : 0) + 1
        store.set(key, { value: String(next), expiresAtMs: entry?.expiresAtMs })
        return next
      }),
    incrWithExpire: (key: string, ttlSeconds: number) =>
      Effect.sync(() => {
        const entry = getEntry(key)
        const next = (entry ? Number.parseInt(entry.value, 10) || 0 : 0) + 1
        store.set(key, {
          value: String(next),
          expiresAtMs: entry?.expiresAtMs ?? nowMillis() + Math.max(1, ttlSeconds) * 1_000,
        })
        return next
      }),
  }
}

/**
 * 构建共享会话存储适配器：
 * - 托管 Better Auth `secondaryStorage`（`session:{token}` / 原子 ZSET `active-sessions:{userId}` / `revoked-sessions-before:{userId}`）；
 * - 维护 `session:id:{sessionId} -> token` 反向索引、`session-epoch:{userId}` 单调代次及 `dbsc:session:{sessionId}` 原子设备绑定态；
 * - 透传请求 Effect `Context` 与注入 `Clock`，并支持 `enrollment.sessionOverlay` 在事务提交后两阶段（先 set 后 delete）不可中断刷盘。
 */
export function makeSessionStore(
  redis: RedisServiceShape | undefined,
  clock: Clock.Clock,
): SessionStoreShape {
  const kv = redis ?? makeMemoryKv(clock)
  const pg = redis?.postgres && postgresSessions(redis.postgres)
  const readKey = (key: string) =>
    pg && isSessionTokenKey(key) ? pg.get(key.slice(SESSION_KEY_PREFIX.length)) : kv.get(key)

  // 仅当 rawClient 具备真实 Redis ZSET/Hash 能力时启用 Lua 原生路径；兼容仅实现 eval 的配额单测桩
  const rawRedis =
    redis?.rawClient &&
    typeof redis.rawClient.zrangebyscore === 'function' &&
    typeof redis.rawClient.hmget === 'function'
      ? redis.rawClient
      : undefined
  // 仅供单测和轻量开发的活跃会话镜像
  const memoryActiveZsets = new Map<string, Map<string, number>>()
  const getNowMs = () => clock.currentTimeMillisUnsafe()

  const runWithContext = <A>(effect: Effect.Effect<A, AppError>) => {
    const baseContext = authRequestContext.getStore()?.context ?? Context.empty()
    return Effect.runPromiseWith(Context.add(baseContext, Clock.Clock, clock))(
      effect.pipe(
        Effect.mapError((error) =>
          error.code === 'SESSION_EXPIRED'
            ? new APIError('UNAUTHORIZED', { code: error.code, message: error.message })
            : error,
        ),
      ),
    )
  }

  // 绑定到具体请求或其事务叠加层。刷盘时已退出 enrollment 的异步上下文，仍须一次性核销。
  const creations = new WeakMap<CreationScope, SessionCreation>()
  const markSessionCreation: SessionStoreShape['markSessionCreation'] = (state, session, epoch) => {
    const { id, userId, token } = session
    creations.set(state.enrollment?.sessionOverlay ?? state, {
      id,
      userId,
      token,
      epoch,
      previousId: state.enrollment ? state.sessionId : undefined,
    })
  }

  const addMemorySessionRef = (
    userId: string,
    token: string,
    expiresAtMs: number,
    nowMs: number,
  ) => {
    let set = memoryActiveZsets.get(userId)
    if (!set) {
      set = new Map()
      memoryActiveZsets.set(userId, set)
    }
    set.set(token, expiresAtMs)
    for (const [candidate, exp] of set.entries()) {
      if (exp <= nowMs) {
        set.delete(candidate)
      }
    }
  }

  const removeActiveSessionRef = Effect.fnUntraced(function* (
    userId: string,
    token: string,
    nowMs: number,
  ) {
    if (rawRedis) {
      const client = rawRedis
      yield* Effect.tryPromise({
        try: async () => {
          await client.eval(
            ZREM_ACTIVE_SESSION_LUA,
            1,
            activeSessionsKey(userId),
            token,
            String(nowMs),
          )
        },
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause: sanitizeLuaErrorCause(cause),
            why: '原子移除用户活跃会话索引失败',
          }),
      })
      return
    }
    const set = memoryActiveZsets.get(userId)
    if (!set) {
      return
    }
    set.delete(token)
    for (const [candidate, exp] of set.entries()) {
      if (exp <= nowMs) {
        set.delete(candidate)
      }
    }
    if (set.size === 0) {
      memoryActiveZsets.delete(userId)
    }
  })

  const deleteActiveSessionsIndex = Effect.fnUntraced(function* (userId: string) {
    if (pg) {
      yield* pg.refs(userId, true)
      return
    }
    if (redis?.rawClient) {
      yield* kv.del(activeSessionsKey(userId))
      return
    }
    memoryActiveZsets.delete(userId)
  })

  const readActiveSessionRefs = Effect.fnUntraced(function* (userId: string, nowMs: number) {
    if (pg) {
      return yield* pg.refs(userId)
    }
    if (rawRedis) {
      const client = rawRedis
      const rawPairs = yield* Effect.tryPromise({
        try: () =>
          client.zrangebyscore(activeSessionsKey(userId), `(${nowMs}`, '+inf', 'WITHSCORES'),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause: sanitizeLuaErrorCause(cause),
            why: '读取用户活跃会话索引失败',
          }),
      })
      const refs: ActiveSessionReference[] = []
      for (let i = 0; i + 1 < rawPairs.length; i += 2) {
        const token = rawPairs[i]
        const exp = Number(rawPairs[i + 1])
        if (token && Number.isFinite(exp) && exp > nowMs) {
          refs.push({ token, expiresAt: exp })
        }
      }
      return refs
    }
    const set = memoryActiveZsets.get(userId)
    if (!set) {
      return [] as ActiveSessionReference[]
    }
    const refs: ActiveSessionReference[] = []
    for (const [token, exp] of set.entries()) {
      if (exp <= nowMs) {
        set.delete(token)
      } else {
        refs.push({ token, expiresAt: exp })
      }
    }
    if (set.size === 0) {
      memoryActiveZsets.delete(userId)
    }
    return refs
  })

  const writeSessionPayload = Effect.fnUntraced(function* (
    mappedKey: string,
    rawValue: string,
    ttlSeconds: number | undefined,
    create?: SessionCreation,
  ) {
    const parsed = parseStoredSessionRecord(rawValue)
    if (
      !parsed ||
      mappedKey !== sessionTokenKey(parsed.session.token) ||
      (parsed.user.id !== undefined && parsed.user.id !== parsed.session.userId)
    ) {
      return false
    }
    const { id, userId, token, createdAt, expiresAt } = parsed.session
    if (create && (create.id !== id || create.userId !== userId || create.token !== token)) {
      return false
    }
    const nowMs = getNowMs()
    const expiresAtMs = expiresAt.epochMilliseconds
    const effectiveTtl =
      ttlSeconds === undefined ? ttlSecondsFrom(expiresAtMs, nowMs) : Math.trunc(ttlSeconds)
    if (effectiveTtl <= 0 || expiresAtMs <= nowMs) {
      return false
    }
    const indexKey = sessionIdIndexKey(id)
    const dbscKey = dbscSessionKey(id)
    if (pg) {
      return yield* pg.write({
        id,
        userId,
        token,
        payload: rawValue,
        ttl: effectiveTtl,
        createdMs: createdAt.epochMilliseconds,
        expiresMs: expiresAtMs,
        epoch: create?.epoch,
        previousId: create?.previousId,
      })
    }

    if (rawRedis) {
      const client = rawRedis
      const result = yield* Effect.tryPromise({
        try: () =>
          client.eval(
            SET_SESSION_PRESERVE_DBSC_LUA,
            8,
            mappedKey,
            indexKey,
            dbscKey,
            revokedBeforeKey(userId),
            activeSessionsKey(userId),
            sessionEpochKey(userId),
            create?.previousId ? sessionIdIndexKey(create.previousId) : indexKey,
            create?.previousId ? dbscSessionKey(create.previousId) : dbscKey,
            rawValue,
            String(effectiveTtl),
            token,
            id,
            userId,
            String(createdAt.epochMilliseconds),
            String(expiresAtMs),
            String(nowMs),
            create ? 'create' : 'update',
            create ? String(create.epoch) : '',
            create?.previousId ?? '',
            (client.options.keyPrefix ?? '') + SESSION_KEY_PREFIX,
          ),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause: sanitizeLuaErrorCause(cause),
            why: '原子写入 Redis 会话失败',
          }),
      })
      return Number(result) === 1
    }

    const revokedBefore = Number((yield* kv.get(revokedBeforeKey(userId))) ?? '0')
    if (!Number.isFinite(revokedBefore) || createdAt.epochMilliseconds < revokedBefore) {
      return false
    }
    let valueToStore = rawValue
    const existingDbsc = yield* kv.get(dbscKey)
    let bound = existingDbsc !== null
    if (create) {
      if (create.previousId) {
        const previous = yield* kv.get(sessionIdIndexKey(create.previousId))
        const old = previous && parseStoredSessionRecord(yield* kv.get(sessionTokenKey(previous)))
        if (
          !old ||
          old.session.id !== create.previousId ||
          old.session.userId !== userId ||
          old.session.expiresAt.epochMilliseconds <= nowMs
        ) {
          return false
        }
      }
      if (((yield* kv.get(sessionEpochKey(userId))) ?? '0') !== String(create.epoch)) {
        return false
      }
    } else {
      const previous = parseStoredSessionRecord(yield* kv.get(mappedKey))?.session
      if (
        !previous ||
        previous.id !== id ||
        previous.userId !== userId ||
        previous.token !== token ||
        (yield* kv.get(indexKey)) !== token
      ) {
        return false
      }
      bound ||= previous.deviceBound
    }
    if (bound) {
      const obj = JSON.parse(rawValue) as { session: Record<string, unknown> }
      valueToStore = JSON.stringify({ ...obj, session: { ...obj.session, deviceBound: true } })
    }
    if (existingDbsc !== null) {
      yield* kv.set(dbscKey, existingDbsc, effectiveTtl)
    }
    yield* kv.set(mappedKey, valueToStore, effectiveTtl)
    yield* kv.set(indexKey, token, effectiveTtl)
    addMemorySessionRef(userId, token, expiresAtMs, nowMs)
    return true
  })

  const applySetDirect = Effect.fnUntraced(function* (
    mappedKey: string,
    value: string,
    ttl: number | undefined,
    scope: CreationScope | undefined,
  ) {
    if (isSessionTokenKey(mappedKey)) {
      const pending = scope && creations.get(scope)
      const create = pending && mappedKey === sessionTokenKey(pending.token) ? pending : undefined
      if (scope && create) {
        creations.delete(scope)
      }
      const written = yield* writeSessionPayload(mappedKey, value, ttl, create)
      // 刷新已吊销的会话直接丢弃；新建被拒则必须阻止签发 Cookie 和后续叠加层删除。
      if (create && !written) {
        return yield* appError('SESSION_EXPIRED')
      }
      return
    }
    if (mappedKey.startsWith(REVOKED_BEFORE_PREFIX)) {
      yield* kv.set(mappedKey, value, ttl)
    }
  })

  const applyDeleteDirect = Effect.fnUntraced(function* (mappedKey: string) {
    if (pg && isSessionTokenKey(mappedKey)) {
      yield* pg.remove(mappedKey.slice(SESSION_KEY_PREFIX.length))
      return
    }

    if (isSessionTokenKey(mappedKey)) {
      // 先原子删除主会话键，再清反向索引、DBSC 绑定与活跃集合，防止半删导致主会话存活而 DBSC 降级
      const prevRaw = yield* kv.getDel(mappedKey)
      const prev = parseStoredSessionRecord(prevRaw)
      if (prev) {
        yield* kv.del(sessionIdIndexKey(prev.session.id), dbscSessionKey(prev.session.id))
        yield* removeActiveSessionRef(prev.session.userId, prev.session.token, getNowMs())
      }
      return
    }
    if (mappedKey.startsWith(ACTIVE_SESSIONS_PREFIX)) {
      const userId = mappedKey.slice(ACTIVE_SESSIONS_PREFIX.length)
      yield* deleteActiveSessionsIndex(userId)
      return
    }
    yield* kv.del(mappedKey)
  })

  const readActiveRefsWithOverlay = Effect.fnUntraced(function* (
    userId: string,
    overlay: ReadonlyMap<string, SessionOverlayEntry> | undefined,
  ) {
    const nowMs = getNowMs()
    const baseRefs =
      overlay?.get(activeSessionsKey(userId))?.kind === 'delete'
        ? []
        : yield* readActiveSessionRefs(userId, nowMs)
    if (!overlay || overlay.size === 0) {
      return baseRefs
    }
    const merged = new Map<string, number>()
    for (const ref of baseRefs) {
      merged.set(ref.token, ref.expiresAt)
    }
    for (const [mappedKey, entry] of overlay.entries()) {
      if (!isSessionTokenKey(mappedKey)) {
        continue
      }
      const token = mappedKey.slice(SESSION_KEY_PREFIX.length)
      if (entry.kind === 'delete') {
        merged.delete(token)
      } else if (entry.value !== undefined) {
        const parsed = parseStoredSessionRecord(entry.value)
        if (parsed && parsed.session.userId === userId) {
          const exp = parsed.session.expiresAt.epochMilliseconds
          if (exp > nowMs) {
            merged.set(token, exp)
          } else {
            merged.delete(token)
          }
        }
      }
    }
    return [...merged.entries()].map(([token, expiresAt]) => ({ token, expiresAt }))
  })

  const secondaryStorage: SecondaryStorage = {
    get: async (rawKey) => {
      const mapped = classifySecondaryStorageKey(rawKey)
      if (mapped.kind === 'verification') {
        return null
      }
      const overlay = authRequestContext.getStore()?.enrollment?.sessionOverlay
      if (mapped.kind === 'active_sessions') {
        const refs = await runWithContext(readActiveRefsWithOverlay(mapped.userId, overlay))
        return refs.length > 0 ? JSON.stringify(refs) : null
      }
      if (overlay?.has(mapped.key)) {
        const entry = overlay.get(mapped.key)
        return entry?.kind === 'set' ? (entry.value ?? null) : null
      }
      return runWithContext(readKey(mapped.key))
    },
    getAndDelete: async (rawKey) => {
      const mapped = classifySecondaryStorageKey(rawKey)
      if (mapped.kind === 'verification') {
        return null
      }
      const overlay = authRequestContext.getStore()?.enrollment?.sessionOverlay
      if (pg && !overlay) {
        if (mapped.kind === 'session') {
          return runWithContext(pg.remove(mapped.token))
        }
        if (mapped.kind === 'active_sessions') {
          const refs = await runWithContext(pg.refs(mapped.userId, true))
          return refs.length ? JSON.stringify(refs) : null
        }
      }

      if (mapped.kind === 'active_sessions') {
        const refs = await runWithContext(readActiveRefsWithOverlay(mapped.userId, overlay))
        if (overlay) {
          overlay.set(mapped.key, { kind: 'delete' })
        } else {
          await runWithContext(deleteActiveSessionsIndex(mapped.userId))
        }
        return refs.length > 0 ? JSON.stringify(refs) : null
      }
      if (overlay) {
        let value: string | null
        if (overlay.has(mapped.key)) {
          const entry = overlay.get(mapped.key)
          value = entry?.kind === 'set' ? (entry.value ?? null) : null
        } else {
          value = await runWithContext(readKey(mapped.key))
        }
        overlay.set(mapped.key, { kind: 'delete' })
        return value
      }
      if (mapped.kind === 'session') {
        return runWithContext(
          Effect.gen(function* () {
            const raw = yield* kv.getDel(mapped.key)
            const prev = parseStoredSessionRecord(raw)
            if (prev) {
              yield* kv.del(sessionIdIndexKey(prev.session.id), dbscSessionKey(prev.session.id))
              yield* removeActiveSessionRef(prev.session.userId, prev.session.token, getNowMs())
            }
            return raw
          }),
        )
      }
      return runWithContext(kv.getDel(mapped.key))
    },
    set: async (rawKey, value, ttl) => {
      const mapped = classifySecondaryStorageKey(rawKey)
      if (mapped.kind === 'verification' || mapped.kind === 'active_sessions') {
        return
      }
      const state = authRequestContext.getStore()
      const overlay = state?.enrollment?.sessionOverlay
      if (overlay) {
        // 事务中已安排删除的旧会话，不能被稍后完成的用户快照刷新覆盖。
        if (mapped.kind === 'session' && overlay.get(mapped.key)?.kind === 'delete') {
          return
        }
        overlay.set(mapped.key, { kind: 'set', value, ttl })
        return
      }
      await runWithContext(applySetDirect(mapped.key, value, ttl, state))
    },
    delete: async (rawKey) => {
      const mapped = classifySecondaryStorageKey(rawKey)
      if (mapped.kind === 'verification') {
        return
      }
      const overlay = authRequestContext.getStore()?.enrollment?.sessionOverlay
      if (overlay) {
        overlay.set(mapped.key, { kind: 'delete' })
        return
      }
      await runWithContext(applyDeleteDirect(mapped.key))
    },
    increment: async (rawKey, ttl) => {
      const key = authRateLimitKey(rawKey)
      if (ttl > 0) {
        return runWithContext(kv.incrWithExpire(key, Math.max(1, Math.ceil(ttl))))
      }
      return runWithContext(kv.incr(key))
    },
  }

  /**
   * 两阶段不可中断刷盘：先执行全部 `set`（确保新会话与索引落盘），再执行全部 `delete`（移除旧会话），
   * 避免 JS Map 键序导致先删旧会话、写新会话中途失败造成双空踢下线。
   */
  const flushOverlay = (overlay: ReadonlyMap<string, SessionOverlayEntry>) =>
    runWithContext(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const sets: Array<readonly [string, string, number | undefined]> = []
          const deletes: string[] = []
          for (const [mappedKey, entry] of overlay.entries()) {
            if (entry.kind === 'set' && entry.value !== undefined) {
              sets.push([mappedKey, entry.value, entry.ttl] as const)
            } else {
              deletes.push(mappedKey)
            }
          }
          for (const [mappedKey, value, ttl] of sets) {
            yield* applySetDirect(mappedKey, value, ttl, overlay)
          }
          for (const mappedKey of deletes) {
            yield* applyDeleteDirect(mappedKey)
          }
        }),
      ),
    )

  const isSessionLive = (record: StoredSessionRecord, revokedBeforeMs: number, nowMs: number) =>
    record.session.expiresAt.epochMilliseconds > nowMs &&
    record.session.createdAt.epochMilliseconds >= revokedBeforeMs

  const readSessionRecordByToken = Effect.fnUntraced(function* (token: string) {
    const raw = yield* readKey(sessionTokenKey(token))
    const record = parseStoredSessionRecord(raw)
    if (!record) {
      return null
    }
    const nowMs = getNowMs()
    const revokedBeforeMs = parseNonNegativeInt(
      yield* kv.get(revokedBeforeKey(record.session.userId)),
    )
    return isSessionLive(record, revokedBeforeMs, nowMs) ? record : null
  })

  const findSessionById = Effect.fnUntraced(function* (sessionId: string) {
    if (pg) {
      const found = parseStoredSessionRecord(yield* pg.find(sessionId))
      return found &&
        isSessionLive(
          found,
          parseNonNegativeInt(yield* kv.get(revokedBeforeKey(found.session.userId))),
          getNowMs(),
        )
        ? found
        : null
    }
    const token = yield* kv.get(sessionIdIndexKey(sessionId))
    if (!token) {
      return null
    }
    const record = yield* readSessionRecordByToken(token)
    if (!record || record.session.id !== sessionId) {
      return null
    }
    return record
  })

  const listUserSessions = Effect.fnUntraced(function* (userId: string) {
    const nowMs = getNowMs()
    const revokedBeforeMs = parseNonNegativeInt(yield* kv.get(revokedBeforeKey(userId)))
    const raws = pg
      ? (yield* pg.list(userId)).map((row) => row.payload)
      : yield* Effect.gen(function* () {
          const refs = yield* readActiveSessionRefs(userId, nowMs)
          const tokens = [...new Set(refs.map((ref) => ref.token))]
          return tokens.length ? yield* kv.mget(...tokens.map(sessionTokenKey)) : []
        })
    const records: StoredSessionRecord[] = []
    for (const raw of raws) {
      const record = parseStoredSessionRecord(raw ?? null)
      if (
        record &&
        record.session.userId === userId &&
        isSessionLive(record, revokedBeforeMs, nowMs)
      ) {
        records.push(record)
      }
    }
    records.sort(
      (a, b) =>
        b.session.createdAt.epochMilliseconds - a.session.createdAt.epochMilliseconds ||
        a.session.id.localeCompare(b.session.id),
    )
    return records
  })

  const getUserEpoch = Effect.fnUntraced(function* (userId: string) {
    return parseNonNegativeInt(yield* kv.get(sessionEpochKey(userId)))
  })

  const bumpUserEpoch = Effect.fnUntraced(function* (userId: string) {
    if (pg) {
      return yield* pg.bump(userId)
    }
    return yield* kv.incr(sessionEpochKey(userId))
  })

  const revokeSessionById = Effect.fnUntraced(function* (
    sessionId: string,
    expectedUserId?: string,
  ) {
    if (pg) {
      return parseStoredSessionRecord(yield* pg.removeById(sessionId, expectedUserId))
    }
    const found = yield* findSessionById(sessionId)
    if (!found) {
      return null
    }
    if (expectedUserId && found.session.userId !== expectedUserId) {
      return null
    }
    const { userId, token } = found.session
    // 先删主会话、反向索引与 DBSC 绑定，再移除活跃 ZSET 引用，杜绝索引消失而主会话仍存活
    yield* kv.del(sessionTokenKey(token), sessionIdIndexKey(sessionId), dbscSessionKey(sessionId))
    yield* removeActiveSessionRef(userId, token, getNowMs())
    return found
  })

  const revokeUserSessions = Effect.fnUntraced(function* (
    userId: string,
    options?: { readonly keepSessionId?: string | null },
  ) {
    const nowMs = getNowMs()
    const keepSessionId = options?.keepSessionId ?? null
    if (pg) {
      return yield* pg.revoke(
        userId,
        keepSessionId,
        Math.max(DEFAULT_SESSION_EXPIRATION_SECONDS, MIN_REVOKED_BEFORE_TTL_SECONDS),
      )
    }
    // 先推进用户单调代次：任何与本次吊销并发的在途登录在 create.after 复核时均会被立即回滚
    yield* bumpUserEpoch(userId)

    const refs = yield* readActiveSessionRefs(userId, nowMs)
    const uniqueTokens = [...new Set(refs.map((ref) => ref.token))]
    const raws = uniqueTokens.length > 0 ? yield* kv.mget(...uniqueTokens.map(sessionTokenKey)) : []

    const revokedIds: string[] = []
    const revokedTokens: string[] = []
    const keysToDelete: string[] = []

    for (let i = 0; i < uniqueTokens.length; i += 1) {
      const token = uniqueTokens[i]!
      const record = parseStoredSessionRecord(raws[i] ?? null)
      if (record && keepSessionId !== null && record.session.id === keepSessionId) {
        continue
      }
      revokedTokens.push(token)
      keysToDelete.push(sessionTokenKey(token))
      if (record) {
        revokedIds.push(record.session.id)
        keysToDelete.push(sessionIdIndexKey(record.session.id), dbscSessionKey(record.session.id))
      }
    }

    if (keepSessionId === null) {
      const prevRevokedBefore = parseNonNegativeInt(yield* kv.get(revokedBeforeKey(userId)))
      const ttl = Math.max(DEFAULT_SESSION_EXPIRATION_SECONDS, MIN_REVOKED_BEFORE_TTL_SECONDS)
      // 水位线推进到 now+1：同一毫秒内晚到的登录不再被视为存活，兼作跨副本时钟偏差的兜底
      yield* kv.set(revokedBeforeKey(userId), String(Math.max(nowMs + 1, prevRevokedBefore)), ttl)
    }
    if (keysToDelete.length > 0) {
      yield* kv.del(...keysToDelete)
    }
    // 只移除本次快照中的成员，保留推进代次后新登录的会话索引。
    for (const token of revokedTokens) {
      yield* removeActiveSessionRef(userId, token, nowMs)
    }

    return revokedIds
  })

  const revokeUsersSessions = Effect.fnUntraced(function* (userIds: readonly string[]) {
    const uniqueUserIds = [...new Set(userIds)]
    if (uniqueUserIds.length === 0) {
      return
    }
    yield* Effect.forEach(uniqueUserIds, (userId) => revokeUserSessions(userId), {
      concurrency: 5,
      discard: true,
    })
  })

  const bindDevice = Effect.fnUntraced(function* (
    sessionId: string,
    publicKey: string,
    ttlSeconds: number,
  ) {
    if (pg) {
      return yield* pg.bind(sessionId, publicKey)
    }
    const key = dbscSessionKey(sessionId)
    if (rawRedis) {
      const client = rawRedis
      const res = yield* Effect.tryPromise({
        try: async () =>
          client.eval(
            BIND_DEVICE_ATOMIC_LUA,
            2,
            sessionIdIndexKey(sessionId),
            key,
            publicKey,
            // ioredis 只为 KEYS 补前缀，Lua 通过 ARGV 拼出的会话键也须使用同一命名空间。
            (client.options.keyPrefix ?? '') + SESSION_KEY_PREFIX,
          ),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause: sanitizeLuaErrorCause(cause),
            why: '原子写入 DBSC 设备绑定失败',
          }),
      })
      return Number(res) === 1
    }

    // 内存/Stub 路径同样校验主会话存活后再原子更新，不复活已吊销会话
    const existing = yield* kv.get(key)
    if (existing !== null) {
      return false
    }
    const token = yield* kv.get(sessionIdIndexKey(sessionId))
    if (!token) {
      return false
    }
    const raw = yield* readKey(sessionTokenKey(token))
    const record = parseStoredSessionRecord(raw)
    if (!record || record.session.id !== sessionId) {
      return false
    }
    const remainingTtl = ttlSecondsFrom(record.session.expiresAt.epochMilliseconds, getNowMs())
    if (remainingTtl <= 0) {
      return false
    }
    const rawObj = parseJsonSafe(raw!)
    if (!rawObj || typeof rawObj !== 'object' || !('session' in rawObj)) {
      return false
    }
    const obj = rawObj as { session: Record<string, unknown>; user?: unknown }
    yield* kv.set(
      sessionTokenKey(token),
      JSON.stringify({ ...obj, session: { ...obj.session, deviceBound: true } }),
      remainingTtl,
    )
    const dbscTtl = Math.max(1, Math.min(remainingTtl, Math.ceil(ttlSeconds)))
    yield* kv.set(key, JSON.stringify({ publicKey, refreshSlot: 0 }), dbscTtl)
    return true
  })

  const getDeviceBinding = Effect.fnUntraced(function* (sessionId: string) {
    if (pg) {
      return yield* pg.binding(sessionId)
    }
    const key = dbscSessionKey(sessionId)
    if (rawRedis) {
      const client = rawRedis
      const [publicKey, refreshSlotRaw] = yield* Effect.tryPromise({
        try: () => client.hmget(key, 'publicKey', 'refreshSlot'),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause: sanitizeLuaErrorCause(cause),
            why: '读取 DBSC 设备绑定失败',
          }),
      })
      if (typeof publicKey !== 'string' || publicKey.length === 0) {
        return null
      }
      const slot = Number.parseInt(refreshSlotRaw ?? '0', 10)
      return { publicKey, refreshSlot: Number.isFinite(slot) ? slot : 0 }
    }
    const raw = yield* kv.get(key)
    if (!raw) {
      return null
    }
    const parsed = parseJsonSafe(raw)
    if (!parsed || typeof parsed !== 'object') {
      return null
    }
    const obj = parsed as { readonly publicKey?: unknown; readonly refreshSlot?: unknown }
    if (typeof obj.publicKey !== 'string' || obj.publicKey.length === 0) {
      return null
    }
    const slot = typeof obj.refreshSlot === 'number' ? obj.refreshSlot : 0
    return { publicKey: obj.publicKey, refreshSlot: slot }
  })

  const advanceDeviceRefreshSlot = Effect.fnUntraced(function* (sessionId: string, slot: number) {
    if (pg) {
      return yield* pg.advance(sessionId, slot)
    }
    const key = dbscSessionKey(sessionId)
    if (rawRedis) {
      const client = rawRedis
      const res = yield* Effect.tryPromise({
        try: async () => client.eval(ADVANCE_REFRESH_SLOT_LUA, 1, key, String(slot)),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, {
            cause: sanitizeLuaErrorCause(cause),
            why: '更新 DBSC 刷新时间片失败',
          }),
      })
      return Number(res) === 1
    }
    const current = yield* getDeviceBinding(sessionId)
    if (!current || current.refreshSlot >= slot) {
      return false
    }
    const record = yield* findSessionById(sessionId)
    if (!record) {
      return false
    }
    const ttl = Math.max(1, ttlSecondsFrom(record.session.expiresAt.epochMilliseconds, getNowMs()))
    yield* kv.set(key, JSON.stringify({ publicKey: current.publicKey, refreshSlot: slot }), ttl)
    return true
  })

  const seedSession = Effect.fnUntraced(function* (input: SeedSessionInput) {
    const nowMs = getNowMs()
    const createdAt = input.createdAt ?? Temporal.Instant.fromEpochMilliseconds(nowMs)
    const updatedAt = input.updatedAt ?? createdAt
    const expiresAtMs = input.expiresAt.epochMilliseconds
    const ttl = ttlSecondsFrom(expiresAtMs, nowMs)
    if (ttl <= 0) {
      return
    }
    const payload = {
      session: {
        id: input.id,
        userId: input.userId,
        token: input.token,
        ipAddress: input.ipAddress ?? '',
        userAgent: input.userAgent ?? '',
        deviceBound: input.deviceBound ?? false,
        expiresAt: input.expiresAt.toString(),
        createdAt: createdAt.toString(),
        updatedAt: updatedAt.toString(),
      },
      user: input.user ?? { id: input.userId },
    }
    yield* writeSessionPayload(sessionTokenKey(input.token), JSON.stringify(payload), ttl, {
      ...input,
      epoch: yield* getUserEpoch(input.userId),
    })
  })

  return {
    secondaryStorage,
    markSessionCreation,
    flushOverlay,
    listUserSessions,
    findSessionById,
    findSessionByToken: readSessionRecordByToken,
    hasActiveSession: (sessionId, userId) =>
      findSessionById(sessionId).pipe(
        Effect.map((record) => record !== null && record.session.userId === userId),
      ),
    getUserEpoch,
    bumpUserEpoch,
    revokeSessionById,
    revokeUserSessions,
    revokeUsersSessions,
    bindDevice,
    getDeviceBinding,
    advanceDeviceRefreshSlot,
    seedSession,
  }
}

export class SessionStoreService extends Context.Service<SessionStoreService, SessionStoreShape>()(
  '@verluma/api/SessionStoreService',
) {
  /** 生产/共享运行态 Layer：强依赖 `RedisService`，缺省即在装配期失败 */
  static readonly layerLive = Layer.effect(
    SessionStoreService,
    Effect.gen(function* () {
      const redis = yield* RedisService
      const clock = yield* Clock.Clock
      return SessionStoreService.of(makeSessionStore(redis, clock))
    }),
  )

  /** 测试/开发辅助 Layer：优先接入 `RedisService`，未提供时回退进程内内存后端 */
  static readonly layer = Layer.effect(
    SessionStoreService,
    Effect.gen(function* () {
      const redis = Option.getOrUndefined(yield* Effect.serviceOption(RedisService))
      const clock = yield* Clock.Clock
      return SessionStoreService.of(makeSessionStore(redis, clock))
    }),
  )
}
