import { AsyncLocalStorage } from 'node:async_hooks'

import type { passkey } from '@better-auth/passkey'
import {
  type BetterAuthOptions,
  type BetterAuthPlugin,
  type DBAdapter,
  type GenericEndpointContext,
} from 'better-auth'
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  isAPIError,
  revokeSession,
  revokeOtherSessions,
  revokeSessions,
  signOut,
} from 'better-auth/api'
import { deleteSessionCookie } from 'better-auth/cookies'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { Clock, Context, Effect, Option } from 'effect'

import { userDepartmentId } from '#shared/data-scope/strategy'
import { appError } from '#shared/errors'
import {
  LOGIN_MAX_FAILURES_KEY,
  LOGIN_LOCK_MINUTES_KEY,
  parseLoginLockoutValue,
} from '#shared/login-lockout'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { SseHubService } from '#shared/sse-hub'
import {
  requiresTwoFactor,
  hasMandatoryEnrollment,
  twoFactorAvailable,
  type TwoFactorPolicy,
} from '#shared/two-factor-policy'
import { UsernameSchema } from '@verluma/contract'
import { type LoginLogEvent } from '@verluma/contract/enums'
import type { AuditEvent } from '@verluma/db'
import {
  accounts,
  auditLogs,
  loginLogs,
  params,
  passkeys,
  users,
  verifications,
} from '@verluma/db/schema'

import type { AuthContribution } from './auth.layer.ts'
import { AuthzService } from './authz.layer.ts'
import { CaptchaService } from './captcha.layer.ts'
import { DbService, type DbServiceShape } from './db.layer.ts'
import type { LogDrainServiceShape } from './log-drain.layer.ts'
import { RedisService } from './redis.layer.ts'
import { toAuditSecurityLogEvent, toLoginSecurityLogEvent } from './security-log-event.ts'
import type { SessionStoreShape } from './session-store.ts'

export interface AuthRequestState {
  readonly context: Context.Context<never>
  sessionId?: string
  readonly enrollment?: {
    adapter: DBAdapter
    afterCommit: (() => Promise<void>)[]
  }
  login?: { settings: LockoutSettings; subject: string }
  sessionUserId?: string
  deviceBound?: boolean
  lastActiveAt?: Date
  managedEnrollment?: boolean
  enterpriseLogin?: {
    twoFactorEnabled: boolean
    verify: (
      tx: Pick<DbServiceShape['adapterDb'], 'execute' | 'select'>,
      userId: string,
    ) => Promise<boolean>
  }
  loginVersion?: { userId: string; epoch: number; passkeyId?: string }
  twoFactorReadSecrets?: Map<string, string>
  credential?: {
    kind: 'username' | 'two-factor' | 'backup-code-rotation'
    hash?: string
    userId?: string
    twoFactorEnabled?: boolean
    backupCodes?: string
  }
}
export const authRequestContext = new AsyncLocalStorage<AuthRequestState>()
export const BETTER_AUTH_CLIENT_IP_HEADER = 'x-verluma-client-ip'

function runHook<A, E>(request: Request | undefined, effect: Effect.Effect<A, E>) {
  return Effect.runPromiseWith(authRequestContext.getStore()?.context ?? Context.empty())(effect, {
    signal: request?.signal,
  })
}

const BUMP_FAILURE = `
  local count = redis.call('INCR', KEYS[1])
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  if count >= tonumber(ARGV[2]) then
    redis.call('SET', KEYS[2], count, 'EX', ARGV[1])
  end
  return count
`

const loginUnavailable = { code: 'SERVICE_UNAVAILABLE', message: '登录服务暂时不可用，请稍后重试' }

/** 单测兜底锁定表的容量上限：先清理过期项，仍超限时淘汰最久未更新的键，防止无界内存增长 */
const FALLBACK_LOCK_STORE_MAX_ENTRIES = 10_000

/** 登录日志字段上限（与 `LoginLogSchema` 严格对齐，防止超长输入把审计查询打成 500） */
const LOGIN_LOG_MAX_USERNAME = 254
const LOGIN_LOG_MAX_USER_NAME = 100
const LOGIN_LOG_MAX_FAILURE_REASON = 500
const LOGIN_LOG_MAX_IP_ADDRESS = 128
const LOGIN_LOG_MAX_USER_AGENT = 512
const LOGIN_LOG_MAX_TRACE_ID = 128

/** 按列上限截断可选文本，空值原样返回 */
function truncateNullableText(value: string | null | undefined, maxLength: number): string | null {
  if (value == null) {
    return null
  }
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

/** 按列上限截断必填文本 */
function truncateRequiredText(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

interface LockoutSettings {
  readonly maxFailures: number
  readonly lockMinutes: number
}

interface LoginAuditUser {
  readonly username: string | null
  readonly id: string
  readonly name: string
  readonly departmentId: string | null
  readonly status: string
  readonly deletedAt: unknown
  readonly mustChangePassword: boolean
}

type PasskeyEndpoints = ReturnType<typeof passkey>['endpoints']
type PasskeyPath = PasskeyEndpoints[keyof PasskeyEndpoints]['path']
type PasskeyAction = AuditEvent<'passkey'>['action']

const passkeyWriteActions = new Map<string, PasskeyAction>([
  ['/passkey/verify-registration', 'passkey:register'],
  ['/passkey/delete-passkey', 'passkey:delete'],
  ['/passkey/update-passkey', 'passkey:update'],
] satisfies [PasskeyPath, PasskeyAction][])
const MANAGEMENT_FRESH_MS = 5 * 60 * 1000

const credentialManagementPaths = new Set([
  '/passkey/list-user-passkeys',
  '/two-factor/enable',
  '/two-factor/disable',
  '/two-factor/get-totp-uri',
  '/two-factor/generate-backup-codes',
])

export const makeAuthHooks = Effect.fnUntraced(function* (
  sessionStore: SessionStoreShape,
  logDrain?: LogDrainServiceShape,
  policy?: TwoFactorPolicy,
  extension?: AuthContribution,
) {
  const dbService = yield* DbService
  const redisService = Option.getOrUndefined(yield* Effect.serviceOption(RedisService))
  const captcha = Option.getOrUndefined(yield* Effect.serviceOption(CaptchaService))
  const authz = Option.getOrUndefined(yield* Effect.serviceOption(AuthzService))
  const hub = Option.getOrUndefined(yield* Effect.serviceOption(SseHubService))
  // 同一请求的用户更新与端点成功钩子可能同时命中，只递增一次缓存版本。
  const invalidatedRequests = new WeakSet<Request>()
  const invalidatePrincipal = async (request: Request | undefined, userId: string) => {
    if (!authz || (request && invalidatedRequests.has(request))) {
      return
    }
    await runHook(
      request,
      authz.invalidateUserCache(userId).pipe(
        Effect.tapError((error) =>
          Effect.logWarning('认证凭据已变更，用户权限缓存失效失败', { userId, code: error.code }),
        ),
        // 忽略原因：缓存失效已记录警告，凭据变更已生效。
        Effect.ignore,
      ),
    )
    if (request) {
      invalidatedRequests.add(request)
    }
  }
  // 单测环境未提供 RedisService 时的进程内锁定兜底（按应用实例隔离）
  const fallbackLockStore = new Map<
    string,
    { readonly value: number; readonly expiresAtMs: number }
  >()

  const fallbackGet = (key: string): Effect.Effect<number | null> =>
    Effect.gen(function* () {
      const entry = fallbackLockStore.get(key)
      if (!entry) {
        return null
      }
      const now = yield* Clock.currentTimeMillis
      if (now >= entry.expiresAtMs) {
        fallbackLockStore.delete(key)
        return null
      }
      return entry.value
    })

  /**
   * 用户存在时按不可变 ID 计数，账号改名后仍使用同一把锁。
   */
  const lockSubjectFor = (identifier: string, user: LoginAuditUser | null): string =>
    user !== null ? `uid:${user.id}` : identifier

  const lockKeyFor = (subject: string) => `auth:login:lock:${subject}`
  const failKeyFor = (subject: string) => `auth:login:fail:${subject}`

  /** 清理单测兜底锁定表：删除过期项后仍超过上限时淘汰最早写入的键 */
  const pruneFallbackLockStore = (nowMs: number): void => {
    for (const [key, entry] of fallbackLockStore) {
      if (nowMs >= entry.expiresAtMs) {
        fallbackLockStore.delete(key)
      }
    }
    while (fallbackLockStore.size > FALLBACK_LOCK_STORE_MAX_ENTRIES) {
      const oldest = fallbackLockStore.keys().next()
      if (oldest.done === true) {
        break
      }
      fallbackLockStore.delete(oldest.value)
    }
  }

  const readLockoutSettings = Effect.fnUntraced(function* () {
    const rows = yield* dbService.use((d) =>
      d
        .select({ key: params.key, value: params.value, valueType: params.valueType })
        .from(params)
        .where(inArray(params.key, [LOGIN_MAX_FAILURES_KEY, LOGIN_LOCK_MINUTES_KEY])),
    )
    const settings = { maxFailures: 5, lockMinutes: 15 }
    for (const row of rows) {
      const key = row.key
      if (key === LOGIN_MAX_FAILURES_KEY || key === LOGIN_LOCK_MINUTES_KEY) {
        const parsed = parseLoginLockoutValue(key, row.value, row.valueType)
        if (parsed === null) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '登录锁定参数损坏' })
        }
        settings[key === LOGIN_MAX_FAILURES_KEY ? 'maxFailures' : 'lockMinutes'] = parsed
      }
    }
    return settings
  })

  const isLocked = (subject: string) => {
    const key = lockKeyFor(subject)
    if (redisService) {
      return redisService.get(key).pipe(Effect.map((value) => value !== null))
    }
    return fallbackGet(key).pipe(Effect.map((value) => value !== null))
  }

  const clearFailureState = (subject: string): Effect.Effect<void> => {
    const keys = [failKeyFor(subject), lockKeyFor(subject)]
    if (redisService) {
      return redisService
        .del(...keys)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning('登录成功后清理锁定计数失败', { code: error.code }),
          ),
        )
    }
    return Effect.sync(() => {
      for (const key of keys) {
        fallbackLockStore.delete(key)
      }
    })
  }

  const bumpFailure = (subject: string, ttlSeconds: number, maxFailures: number) => {
    const failKey = failKeyFor(subject)
    const lockKey = lockKeyFor(subject)
    if (redisService?.postgres) {
      return redisService.postgres.loginFailure(failKey, lockKey, ttlSeconds, maxFailures)
    }
    const client = redisService?.rawClient
    if (client) {
      return Effect.tryPromise({
        try: async () =>
          Number(await client.eval(BUMP_FAILURE, 2, failKey, lockKey, ttlSeconds, maxFailures)),
        catch: (cause) =>
          appError('INTERNAL_SERVER_ERROR', undefined, { cause, why: 'Redis 写登录失败计数失败' }),
      })
    }
    if (redisService) {
      return Effect.gen(function* () {
        const count = yield* redisService.incrWithExpire(failKey, ttlSeconds)
        if (count >= maxFailures) {
          yield* redisService.set(lockKey, String(count), ttlSeconds)
        }
        return count
      })
    }
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      pruneFallbackLockStore(now)
      const existing = fallbackLockStore.get(failKey)
      const count = existing && now < existing.expiresAtMs ? existing.value + 1 : 1
      fallbackLockStore.set(failKey, { value: count, expiresAtMs: now + ttlSeconds * 1_000 })
      if (count >= maxFailures) {
        fallbackLockStore.set(lockKey, {
          value: count,
          expiresAtMs: now + ttlSeconds * 1_000,
        })
      }
      pruneFallbackLockStore(now)
      return count
    })
  }

  const findUserOrFail = (identifier: string, field: 'username' | 'id', lock = false) =>
    dbService
      .use((d) => {
        const query = d
          .select({
            id: users.id,
            sessionEpoch: users.sessionEpoch,
            enterpriseManaged: users.enterpriseManaged,
            twoFactorEnabled: users.twoFactorEnabled,
            username: users.username,
            name: users.name,
            departmentId: userDepartmentId,
            status: users.status,
            deletedAt: users.deletedAt,
            mustChangePassword: users.mustChangePassword,
          })
          .from(users)
          .where(
            field === 'id' ? eq(users.id, identifier) : sql`lower(${users[field]}) = ${identifier}`,
          )
          .limit(1)
        return lock ? query.for('update') : query
      })
      .pipe(Effect.map((rows) => rows[0] ?? null))

  const findUser = (
    identifier: string,
    field: 'username' | 'id',
  ): Effect.Effect<LoginAuditUser | null> =>
    findUserOrFail(identifier, field).pipe(Effect.catch(() => Effect.succeed(null)))

  async function findUserForAuth(
    request: Request | undefined,
    identifier: string,
    field: 'username' | 'id',
  ) {
    const result = await runHook(request, findUserOrFail(identifier, field).pipe(Effect.result))
    if (result._tag === 'Failure') {
      throw new APIError('SERVICE_UNAVAILABLE', loginUnavailable)
    }
    return result.success
  }

  interface LoginLogInput {
    readonly headers: Headers | undefined
    readonly identifier: string
    readonly eventType: LoginLogEvent
    readonly status: 'success' | 'failed'
    readonly user?: LoginAuditUser | null
    readonly userId?: string | null
    readonly failureReason?: string
  }

  const insertLoginLog = (input: LoginLogInput) => {
    const traceId = input.headers?.get('x-trace-id') ?? 'unknown'
    const userAgent = input.headers?.get('user-agent')
    return dbService
      .use((d) =>
        d
          .insert(loginLogs)
          .values({
            userId: input.userId ?? input.user?.id ?? null,
            // 按登录日志契约截断外部请求头。
            // 恶意输入不得污染审计表，否则列表查询的 Zod 严格校验会直接 500
            username: truncateRequiredText(
              input.identifier.length > 0 ? input.identifier : 'unknown',
              LOGIN_LOG_MAX_USERNAME,
            ),
            userName: truncateNullableText(input.user?.name ?? null, LOGIN_LOG_MAX_USER_NAME),
            departmentId: input.user?.departmentId ?? null,
            eventType: input.eventType,
            status: input.status,
            failureReason: truncateNullableText(
              input.failureReason ?? null,
              LOGIN_LOG_MAX_FAILURE_REASON,
            ),
            ipAddress: truncateNullableText(
              input.headers?.get(BETTER_AUTH_CLIENT_IP_HEADER),
              LOGIN_LOG_MAX_IP_ADDRESS,
            ),
            userAgent: truncateNullableText(userAgent, LOGIN_LOG_MAX_USER_AGENT),
            traceId: truncateRequiredText(traceId, LOGIN_LOG_MAX_TRACE_ID),
          })
          .returning(),
      )
      .pipe(
        Effect.flatMap(([inserted]) => {
          if (!logDrain?.enabled || !inserted) {
            return Effect.void
          }
          return dbService.onAfterCommit(
            Effect.suspend(() => logDrain.emit(toLoginSecurityLogEvent(inserted, logDrain.source))),
          )
        }),
      )
  }
  // 普通登录日志不改变验证结果。会话撤销则须与对应记录共同提交。
  const writeLoginLog = (input: LoginLogInput) =>
    insertLoginLog(input).pipe(
      // 忽略原因：日志失败不应改变登录结果。
      Effect.ignore,
    )

  // 复用 SDK 的参数校验、敏感会话中间件与来源检查，替换其逐条删除和忽略登出异常的写入路径。
  const revoke = async (
    ctx: GenericEndpointContext,
    target: 'current' | 'others' | 'all' | { token: string },
  ) => {
    const state = authRequestContext.getStore()
    const userId = state?.sessionUserId
    const current = state?.sessionId
    if (!current || !userId) {
      if (target === 'current') {
        deleteSessionCookie(ctx)
        return
      }
      throw new APIError('UNAUTHORIZED', { message: '请先登录' })
    }
    const result = await runHook(
      ctx.request,
      dbService
        .withTransaction(
          Effect.gen(function* () {
            const user = yield* findUserOrFail(userId, 'id', true)
            if (
              !user ||
              (target !== 'current' &&
                !(yield* sessionStore.hasActiveSession(current, userId, { lock: true })))
            ) {
              return yield* appError('UNAUTHORIZED')
            }
            let ids: readonly string[]
            if (target === 'all' || target === 'others') {
              ids = yield* sessionStore.revokeUserSessions(userId, {
                keepSessionId: target === 'others' ? current : null,
              })
            } else {
              const id =
                target === 'current'
                  ? current
                  : (yield* sessionStore.findSessionByToken(target.token))?.session.id
              const removed = id ? yield* sessionStore.revokeSessionById(id, userId) : null
              ids = removed ? [removed.session.id] : []
            }
            if (ids.length || target === 'others' || target === 'all') {
              yield* insertLoginLog({
                headers: ctx.headers,
                user,
                identifier: user.username,
                eventType: target === 'current' ? 'logout' : 'session_revoked',
                status: 'success',
              })
              if (hub) {
                yield* dbService.onAfterCommit(
                  target === 'all'
                    ? hub.disconnectUser(userId)
                    : Effect.forEach(ids, (id) => hub.disconnectSession(id), { discard: true }),
                )
              }
            }
            return target === 'current' || target === 'all' || ids.includes(current)
          }),
        )
        .pipe(Effect.result),
    )
    if (result._tag === 'Failure') {
      if (result.failure.code === 'UNAUTHORIZED') {
        throw new APIError('UNAUTHORIZED', { message: '会话已失效，请重新登录' })
      }
      throw new APIError('SERVICE_UNAVAILABLE', loginUnavailable)
    }
    if (result.success) {
      deleteSessionCookie(ctx)
    }
  }
  const revocationPlugin = {
    id: 'verluma-session-revocation',
    endpoints: {
      signOut: createAuthEndpoint(signOut.path, signOut.options, async (ctx) => {
        await revoke(ctx, 'current')
        return ctx.json({ success: true })
      }),
      revokeSession: createAuthEndpoint(revokeSession.path, revokeSession.options, async (ctx) => {
        await revoke(ctx, { token: ctx.body.token })
        return ctx.json({ status: true })
      }),
      revokeOtherSessions: createAuthEndpoint(
        revokeOtherSessions.path,
        revokeOtherSessions.options,
        async (ctx) => {
          await revoke(ctx, 'others')
          return ctx.json({ status: true })
        },
      ),
      revokeSessions: createAuthEndpoint(
        revokeSessions.path,
        revokeSessions.options,
        async (ctx) => {
          await revoke(ctx, 'all')
          return ctx.json({ status: true })
        },
      ),
    },
  } satisfies BetterAuthPlugin
  const signInField = (path: string) => (path === '/sign-in/username' ? 'username' : null)
  const identifierFrom = (body: unknown, field: string) => {
    const raw = body && typeof body === 'object' ? Reflect.get(body, field) : undefined
    return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  }
  const before = createAuthMiddleware(async (ctx) => {
    const passkeyWrite =
      ctx.path === '/passkey/generate-register-options' || passkeyWriteActions.has(ctx.path)
    const state = authRequestContext.getStore()
    const mode = extension?.route(ctx.path)
    const browser = mode === 'browser' || mode === 'authorize' || mode === 'consent'
    // 授权服务器会在登录成功后内部重新派发授权端点，此时入口预检还没有新员工会话。
    const browserSession = browser ? await getSessionFromCtx(ctx) : null
    const userId = browser ? browserSession?.user.id : state?.sessionUserId
    if (browser) {
      if (ctx.headers?.has('authorization')) {
        throw new APIError('UNAUTHORIZED', { message: '请使用管理台浏览器会话' })
      }
      if (!browserSession) {
        if (mode === 'authorize') {
          return
        }
        throw new APIError('UNAUTHORIZED', { message: '请先登录' })
      }
      if (
        !(await runHook(
          ctx.request,
          sessionStore.hasActiveSession(browserSession.session.id, browserSession.user.id),
        ))
      ) {
        throw new APIError('UNAUTHORIZED', { message: '会话已失效，请重新登录' })
      }
      const now = await runHook(ctx.request, Clock.currentTimeMillis)
      if (now - browserSession.session.createdAt.getTime() >= MANAGEMENT_FRESH_MS) {
        if (mode === 'authorize') {
          const params =
            ctx.method === 'POST' &&
            ctx.request?.url &&
            new URL(ctx.request.url).pathname.endsWith(ctx.path)
              ? ctx.body
              : ctx.query
          if (params && params.prompt !== 'none') {
            // SDK 登录后只移除 login，保留客户端明确要求的再次同意。
            params.prompt = params.prompt ? `${params.prompt} login` : 'login'
          } else {
            throw new APIError('FORBIDDEN', {
              code: 'FRESH_SESSION_REQUIRED',
              message: '请重新登录',
            })
          }
        } else if (ctx.method === 'POST' && !(mode === 'consent' && ctx.body?.accept === false)) {
          throw new APIError('FORBIDDEN', {
            code: 'FRESH_SESSION_REQUIRED',
            message: '请重新登录后再管理授权',
          })
        }
      }
    }
    if (
      hasMandatoryEnrollment(policy) &&
      ctx.path.startsWith('/two-factor/') &&
      ctx.body?.trustDevice === true
    ) {
      throw new APIError('FORBIDDEN', { message: '强制两步验证策略下不能记住设备' })
    }
    if (state && ctx.path === '/passkey/verify-authentication') {
      const id = ctx.body?.response?.id
      if (typeof id === 'string') {
        const [version] = await runHook(
          ctx.request,
          dbService.use((d) =>
            d
              .select({ userId: users.id, epoch: users.sessionEpoch, passkeyId: passkeys.id })
              .from(passkeys)
              .innerJoin(users, eq(users.id, passkeys.userId))
              .where(eq(passkeys.credentialID, id))
              .limit(1),
          ),
        )
        state.loginVersion = version
      }
    }
    if (
      state &&
      !userId &&
      (ctx.path === '/two-factor/verify-totp' || ctx.path === '/two-factor/verify-backup-code')
    ) {
      const cookie = ctx.context.createAuthCookie('two_factor')
      const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret)
      if (identifier && !identifier.startsWith('2fa-enterprise-')) {
        // 先记录挑战所属账号和密码版本。SDK 核销挑战后、会话插入前仍要在锁内复核。
        const [version] = await runHook(
          ctx.request,
          dbService.use((d) =>
            d
              .select({ userId: users.id, epoch: users.sessionEpoch, password: accounts.password })
              .from(verifications)
              .innerJoin(users, eq(verifications.value, sql`${users.id}::text`))
              .innerJoin(
                accounts,
                and(
                  eq(accounts.userId, users.id),
                  eq(accounts.providerId, 'credential'),
                  eq(accounts.accountId, sql`${users.id}::text`),
                ),
              )
              .where(eq(verifications.identifier, identifier))
              .limit(1),
          ),
        )
        if (version) {
          state.loginVersion = { userId: version.userId, epoch: version.epoch }
          state.credential = { kind: 'two-factor', hash: version.password ?? undefined }
        }
      }
    }
    const manageTwoFactor = ctx.path.startsWith('/two-factor/') && userId !== undefined
    if (browser || passkeyWrite || credentialManagementPaths.has(ctx.path) || manageTwoFactor) {
      if (!userId || !state) {
        throw new APIError('UNAUTHORIZED', { message: '请先登录' })
      }
      const user = await findUserForAuth(ctx.request, userId, 'id')
      if (!user || user.status !== 'active' || user.deletedAt !== null) {
        throw new APIError('FORBIDDEN', {
          code: 'ACCOUNT_DISABLED',
          message: '账号已被禁用或已删除',
        })
      }
      if (user.mustChangePassword) {
        const error = appError('PASSWORD_CHANGE_REQUIRED')
        throw new APIError('FORBIDDEN', { code: error.code, message: error.message })
      }
      if (manageTwoFactor && !twoFactorAvailable(user, policy)) {
        throw new APIError('FORBIDDEN', {
          code: 'TWO_FACTOR_DISABLED',
          message: '当前环境未开放两步验证设置',
        })
      }
      // 只允许无密码托管账号用刚签发的浏览器会话完成首次绑定。后续不得覆盖、关闭或导出密钥。
      if (user.enterpriseManaged && manageTwoFactor) {
        state.managedEnrollment = true
        const session = await getSessionFromCtx(ctx)
        const now = await runHook(ctx.request, Clock.currentTimeMillis)
        if (
          !session ||
          ctx.headers?.has('authorization') ||
          ctx.body?.trustDevice === true ||
          ctx.headers?.get('origin') !== new URL(ctx.context.baseURL).origin ||
          user.twoFactorEnabled ||
          (ctx.path !== '/two-factor/enable' && ctx.path !== '/two-factor/verify-totp') ||
          now - session.session.createdAt.getTime() >= MANAGEMENT_FRESH_MS
        ) {
          throw new APIError('FORBIDDEN', { message: '请使用新的企业登录会话首次绑定验证器' })
        }
      }
      if (
        (user.enterpriseManaged || hasMandatoryEnrollment(policy)) &&
        (browser || passkeyWrite || ctx.path === '/two-factor/disable')
      ) {
        const principal = await runHook(
          ctx.request,
          loadPrincipalFromDb(userId, true).pipe(Effect.provideService(DbService, dbService)),
        )
        if (
          !principal ||
          (requiresTwoFactor(principal, policy) &&
            (!principal.twoFactorEnabled || ctx.path === '/two-factor/disable'))
        ) {
          throw new APIError('FORBIDDEN', {
            code: 'TWO_FACTOR_REQUIRED',
            message: '当前账号必须开启两步验证',
          })
        }
      }
      if (ctx.path === '/two-factor/generate-backup-codes') {
        state.credential = { kind: 'backup-code-rotation' }
        ctx.setHeader('cache-control', 'no-store')
      }
    }
    if (passkeyWrite) {
      const session = await getSessionFromCtx(ctx)
      if (!session || ctx.headers?.has('authorization')) {
        throw new APIError('UNAUTHORIZED', { message: '请使用管理台浏览器会话管理通行密钥' })
      }
      const now = await runHook(ctx.request, Clock.currentTimeMillis)
      if (now - session.session.createdAt.getTime() >= MANAGEMENT_FRESH_MS) {
        throw new APIError('FORBIDDEN', { message: '请重新登录后再管理通行密钥' })
      }
      if (ctx.path === '/passkey/verify-registration' && ctx.body?.createSession === true) {
        throw new APIError('BAD_REQUEST', { message: '添加通行密钥时不能创建新会话' })
      }
    }
    const field = signInField(ctx.path)
    if (!field) {
      return
    }
    if (
      ctx.headers?.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
    ) {
      throw new APIError('UNSUPPORTED_MEDIA_TYPE', {
        code: 'BAD_REQUEST',
        message: '登录请求仅支持 application/json 格式',
      })
    }
    const parsed = UsernameSchema.safeParse(ctx.body?.username)
    if (!parsed.success) {
      throw new APIError('BAD_REQUEST', {
        code: 'BAD_REQUEST',
        message: '登录请求缺少有效的登录标识',
      })
    }
    const identifier = parsed.data
    if (captcha) {
      const result = await runHook(
        ctx.request,
        captcha
          .verifyToken({
            scene: 'admin-login',
            token: ctx.headers.get('x-captcha-token')?.trim() ?? '',
          })
          .pipe(Effect.result),
      )
      if (result._tag === 'Failure') {
        throw new APIError('BAD_REQUEST', { code: 'BAD_REQUEST', message: result.failure.message })
      }
    }
    // 安全前置校验必须区分「查无此人」与「数据库不可用」：DB 异常按 Fail-Closed 返回 503，防止退化到错误锁键绕过锁定
    const user = await findUserForAuth(ctx.request, identifier, field)
    const config = await runHook(ctx.request, readLockoutSettings().pipe(Effect.result))
    if (config._tag === 'Failure') {
      throw new APIError('SERVICE_UNAVAILABLE', loginUnavailable)
    }
    const subject = lockSubjectFor(identifier, user)
    if (state) {
      state.loginVersion = user ? { userId: user.id, epoch: user.sessionEpoch } : undefined
      state.credential = { kind: 'username' }
      state.login = { settings: config.success, subject }
    }
    const lock = await runHook(ctx.request, isLocked(subject).pipe(Effect.result))
    if (lock._tag === 'Failure') {
      throw new APIError('SERVICE_UNAVAILABLE', loginUnavailable)
    }
    if (lock.success) {
      const settings = config.success
      const error = appError('ACCOUNT_LOCKED', { retryAfterMinutes: settings.lockMinutes })
      await runHook(
        ctx.request,
        writeLoginLog({
          headers: ctx.headers,
          identifier,
          user,
          eventType: 'account_locked',
          status: 'failed',
          failureReason: error.message,
        }),
      )
      throw new APIError('TOO_MANY_REQUESTS', { code: error.code, message: error.message })
    }
  })
  // 顶层 after 先于插件执行，审计必须排在 twoFactor 插件之后才能观察最终认证结果。
  const after = createAuthMiddleware(async (ctx) => {
    const field = signInField(ctx.path)
    const verify =
      ctx.path === '/two-factor/verify-totp' || ctx.path === '/two-factor/verify-backup-code'
    const result: unknown = ctx.context.returned
    const failed = isAPIError(result)
    const passkeyAction = passkeyWriteActions.get(ctx.path)
    if (passkeyAction && !failed) {
      const userId = ctx.context.session?.user.id
      const user = userId ? await runHook(ctx.request, findUser(userId, 'id')) : null
      if (user) {
        await runHook(
          ctx.request,
          dbService
            .use((d) =>
              d
                .insert(auditLogs)
                .values({
                  actorId: user.id,
                  actorName: user.name,
                  departmentId: user.departmentId,
                  action: passkeyAction,
                  resourceType: 'passkey',
                  traceId: truncateRequiredText(
                    ctx.headers?.get('x-trace-id') ?? 'unknown',
                    LOGIN_LOG_MAX_TRACE_ID,
                  ),
                  ipAddress: truncateNullableText(
                    ctx.headers?.get(BETTER_AUTH_CLIENT_IP_HEADER),
                    LOGIN_LOG_MAX_IP_ADDRESS,
                  ),
                  userAgent: truncateNullableText(
                    ctx.headers?.get('user-agent'),
                    LOGIN_LOG_MAX_USER_AGENT,
                  ),
                } satisfies typeof auditLogs.$inferInsert & AuditEvent<'passkey'>)
                .returning(),
            )
            .pipe(
              Effect.flatMap(([inserted]) => {
                if (!logDrain?.enabled || !inserted) {
                  return Effect.void
                }
                return dbService.onAfterCommit(
                  Effect.suspend(() =>
                    logDrain.emit(toAuditSecurityLogEvent(inserted, logDrain.source)),
                  ),
                )
              }),
              // 忽略原因：审计失败不应覆盖凭据操作的结果。
              Effect.ignore,
            ),
        )
      }
      return
    }
    if (ctx.path === '/passkey/verify-authentication') {
      const userId = ctx.context.newSession?.user.id
      const user = userId ? await runHook(ctx.request, findUser(userId, 'id')) : null
      const success = !failed && userId !== undefined
      if (success) {
        await runHook(ctx.request, clearFailureState(`uid:${userId}`))
      }
      await runHook(
        ctx.request,
        writeLoginLog({
          headers: ctx.headers,
          identifier: user?.username ?? userId ?? 'passkey',
          user,
          eventType: success ? 'login_success' : 'login_failed',
          status: success ? 'success' : 'failed',
          ...(!success && { failureReason: '通行密钥验证失败' }),
        }),
      )
      return
    }
    const principal =
      ctx.context.newSession?.user ?? (field ? undefined : ctx.context.session?.user)
    const state = authRequestContext.getStore()
    if (
      ctx.context.newSession &&
      state?.sessionId &&
      state.sessionId !== ctx.context.newSession.session.id &&
      hub
    ) {
      await afterCredentialCommit(() =>
        runHook(ctx.request, hub.disconnectSession(state.sessionId!)),
      )
    }
    if (ctx.path === '/two-factor/enable' && !failed && principal) {
      await invalidatePrincipal(ctx.request, principal.id)
    }
    // 上游以邮箱生成验证器标签。改用登录账号，保留密钥、签发者和算法参数。
    if (
      (ctx.path === '/two-factor/enable' || ctx.path === '/two-factor/get-totp-uri') &&
      principal &&
      result &&
      typeof result === 'object' &&
      'totpURI' in result &&
      typeof result.totpURI === 'string'
    ) {
      const uri = new URL(result.totpURI)
      const username = Reflect.get(principal, 'username')
      if (typeof username === 'string' && username.length > 0) {
        uri.pathname =
          '/' +
          encodeURIComponent(uri.searchParams.get('issuer') ?? ctx.context.appName) +
          ':' +
          encodeURIComponent(username)
        return ctx.json({ ...result, totpURI: uri.toString() })
      }
    }
    if (!field && !verify && ctx.path !== '/enterprise/complete') {
      return
    }
    if (
      result &&
      typeof result === 'object' &&
      'twoFactorRedirect' in result &&
      result.twoFactorRedirect === true
    ) {
      return
    }
    const stateSnapshot = authRequestContext.getStore()
    // 已登录态校验或轮换凭据不代表再次登录。
    if (verify && stateSnapshot?.sessionUserId) {
      if (stateSnapshot.managedEnrollment && !failed) {
        return ctx.json({ ok: true })
      }
      return
    }
    if (!failed && !ctx.context.newSession) {
      return
    }
    const identifier = field
      ? identifierFrom(ctx.body, field)
      : (principal?.id ?? (verify ? 'two-factor' : 'enterprise'))
    const user = principal
      ? await runHook(ctx.request, findUser(principal.id, 'id'))
      : field
        ? await runHook(ctx.request, findUser(identifier, field))
        : null
    const subject =
      stateSnapshot?.login?.subject ??
      (principal ? `uid:${principal.id}` : lockSubjectFor(identifier, user))
    const audit = { headers: ctx.headers, identifier: user?.username ?? identifier, user }
    if (!failed && principal) {
      await runHook(ctx.request, clearFailureState(subject))
      await runHook(
        ctx.request,
        writeLoginLog({ ...audit, eventType: 'login_success', status: 'success' }),
      )
      if (ctx.path === '/two-factor/verify-totp') {
        await invalidatePrincipal(ctx.request, principal.id)
      }
      if (stateSnapshot?.enterpriseLogin) {
        return ctx.json({ ok: true })
      }
      return
    }
    let failureReason =
      ctx.path === '/enterprise/complete' ? '企业身份或登录资格复核失败' : '两步验证码校验失败'
    if (field && failed && result.statusCode === 409) {
      return
    }
    if (field && stateSnapshot?.login) {
      const { settings } = stateSnapshot.login
      const count = await runHook(
        ctx.request,
        bumpFailure(subject, settings.lockMinutes * 60, settings.maxFailures).pipe(Effect.result),
      )
      if (count._tag === 'Failure') {
        // 上游保留密码校验原始状态码，显式响应才能覆盖为风控故障。
        return Response.json(loginUnavailable, { status: 503 })
      }
      failureReason =
        count.success >= settings.maxFailures
          ? '连续登录失败次数过多，账号已暂时锁定'
          : '账号或密码错误'
    }
    if (field && user && (user.status === 'disabled' || user.deletedAt !== null)) {
      await runHook(
        ctx.request,
        writeLoginLog({
          ...audit,
          eventType: 'account_disabled',
          status: 'failed',
          failureReason: '账号已被禁用或已删除',
        }),
      )
      return
    }
    await runHook(
      ctx.request,
      writeLoginLog({
        ...audit,
        eventType: 'login_failed',
        status: 'failed',
        failureReason,
      }),
    )
  })
  function afterCredentialCommit(action: () => Promise<void>) {
    const pending = authRequestContext.getStore()?.enrollment?.afterCommit
    if (pending) {
      pending.push(action)
      return
    }
    return action()
  }
  const databaseHooks = {
    user: {
      update: {
        after: async (user, ctx) => {
          if (ctx?.path.startsWith('/two-factor/')) {
            await afterCredentialCommit(() => invalidatePrincipal(ctx.request, user.id))
          }
        },
      },
    },
  } satisfies NonNullable<BetterAuthOptions['databaseHooks']>
  const auditPlugin = {
    id: 'verluma-auth-audit',
    hooks: { after: [{ matcher: () => true, handler: after }] },
  } satisfies BetterAuthPlugin
  return { before, databaseHooks, auditPlugin, revocationPlugin }
})
