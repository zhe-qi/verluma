import { randomUUID } from 'node:crypto'

import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { passkey } from '@better-auth/passkey'
import {
  betterAuth,
  type BetterAuthOptions,
  type BetterAuthPlugin,
  type DBAdapter,
} from 'better-auth'
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { verifyPassword } from 'better-auth/crypto'
import { bearer } from 'better-auth/plugins/bearer'
import { openAPI } from 'better-auth/plugins/open-api'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { username } from 'better-auth/plugins/username'
import { and, defineRelations, DrizzleQueryError, eq, isNull } from 'drizzle-orm'
import { Clock, Context, Effect, Layer, Option } from 'effect'

import { appError, type AppError } from '#shared/errors'
import { hasMandatoryEnrollment } from '#shared/two-factor-policy'
import { UsernameSchema } from '@verluma/contract'
import { users, accounts, passkeys, twoFactors, verifications } from '@verluma/db/schema'

import {
  makeAuthHooks,
  authRequestContext,
  type AuthRequestState,
  BETTER_AUTH_CLIENT_IP_HEADER,
} from './auth-hooks.ts'
import { DbService, mapPgUniqueViolation, pgSqlState, pgUniqueConstraint } from './db.layer.ts'
import { createDbsc, DBSC_REFRESH_PATH, DBSC_REGISTER_PATH } from './dbsc.ts'
import { isProduction, type AppEnv } from './env.ts'
import { LogDrainService } from './log-drain.layer.ts'
import { RedisService } from './redis.layer.ts'
import { parseSessionExpiry } from './session-expiry.ts'
import { makeSessionStore, type SessionOverlayEntry, SessionStoreService } from './session-store.ts'

const SESSION_LIFETIME_SECONDS = 7 * 24 * 60 * 60
const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60
const DBSC_LOGIN_PATHS = new Set([
  '/sign-in/username',
  '/passkey/verify-authentication',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/enable',
  '/two-factor/disable',
])
const INDEPENDENT_AUTH_PATHS = new Set([
  '/api/auth/sign-in/username',
  '/api/auth/passkey/generate-authenticate-options',
  '/api/auth/passkey/verify-authentication',
  '/api/auth/ok',
  '/api/auth/open-api/generate-schema',
])

export interface AuthSessionRecord {
  readonly sessionId: string
  readonly userId: string
  readonly email: string | null
  readonly name: string
  readonly expiresAt: string
  readonly deviceGrantExpiresAt?: number
}

/** 与 HTTP 框架解耦的原始请求头映射（兼容 Node `IncomingHttpHeaders`） */
type RawAuthHeaders = Readonly<Record<string, string | readonly string[] | undefined>>

export interface AuthServiceShape {
  /** 直接交由 `/api/auth/*` 作用域透传的 Better Auth Web Fetch Handler */
  readonly handler: (request: Request, context?: Context.Context<never>) => Promise<Response>
  /** 从请求头（Cookie 或 Bearer）解析当前会话 */
  readonly getSession: (
    headers: Headers,
    onCookies?: (cookies: string[]) => void,
  ) => Effect.Effect<AuthSessionRecord | null, AppError>
  /**
   * 专供 `/api/v1/*` OpenAPI REST 使用：调用 `getSession` 前显式剥离 `Cookie` 头，
   * 仅允许 `Authorization: Bearer <token>` 认证，防止浏览器自动携带 Cookie 触发 CSRF 穿透。
   */
  readonly getSessionBearerOnly: (
    headers: Headers,
  ) => Effect.Effect<AuthSessionRecord | null, AppError>
  /**
   * 可选零分配凭证头快判（与当前认证适配器启用的凭证协议同源维护）：
   * - 返回 `false` 时 HTTP 层可直接零 Fiber / 零 `Headers` 分配短路 401；
   * - 未提供时调用方按 `true` 保守回退，交由 `getSession*` 决定，避免误杀自定义认证协议。
   */
  readonly hasCredential?: (headers: RawAuthHeaders, mode: 'cookie' | 'bearer') => boolean
}

function hasBearerHeader(headers: RawAuthHeaders): boolean {
  const auth = headers.authorization
  if (typeof auth !== 'string') {
    return false
  }
  const trimmed = auth.trim()
  return trimmed.length > 7 && trimmed.slice(0, 7).toLowerCase() === 'bearer '
}

/**
 * 与当前 Better Auth（Cookie + `bearer()` 插件）协议同源的凭证头快判：
 * 后续若接入 `apiKey()` 等新凭证插件，只需在此同步补齐对应请求头，HTTP 层零改动。
 */
export function hasBetterAuthCredential(
  headers: RawAuthHeaders,
  mode: 'cookie' | 'bearer',
): boolean {
  if (mode === 'bearer') {
    return hasBearerHeader(headers)
  }
  const cookie = headers.cookie
  return (typeof cookie === 'string' && cookie.trim().length > 0) || hasBearerHeader(headers)
}

/** 显式剥离请求头中的 `Cookie`，保证非浏览器 REST 接口只认 Bearer Token */
export function stripCookieHeader(headers: Headers): Headers {
  const sanitized = new Headers(headers)
  sanitized.delete('cookie')
  return sanitized
}

/**
 * 严格规范化 Better Auth 会话响应：关键字段（`sessionId`、`userId`、`expiresAt`）任一缺失或非法
 * 一律判定为无效会话返回 `null`，严禁用空字符串占位导致后续按会话踢人或审计记录失真。
 */
function normalizeSessionResult(raw: unknown) {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const obj = raw as {
    readonly session?: {
      readonly id?: unknown
      readonly expiresAt?: unknown
      readonly deviceBound?: unknown
    }
    readonly user?: { readonly id?: unknown; readonly email?: unknown; readonly name?: unknown }
  }
  if (
    !obj.session ||
    !obj.user ||
    typeof obj.session.id !== 'string' ||
    obj.session.id.trim().length === 0 ||
    typeof obj.user.id !== 'string' ||
    obj.user.id.trim().length === 0 ||
    (obj.user.email !== null &&
      obj.user.email !== undefined &&
      typeof obj.user.email !== 'string') ||
    typeof obj.user.name !== 'string'
  ) {
    return null
  }

  const expiresAt = parseSessionExpiry(obj.session.expiresAt)
  if (expiresAt === null) {
    return null
  }

  return {
    sessionId: obj.session.id,
    deviceBound: obj.session.deviceBound !== false,
    userId: obj.user.id,
    email: obj.user.email ?? null,
    name: obj.user.name,
    expiresAt,
  }
}

const authSchema = {
  user: users,
  account: accounts,
  verification: verifications,
  twoFactor: twoFactors,
  passkey: passkeys,
}

/**
 * Better Auth Drizzle 1.0 Relations v2 关系映射：
 * 供 `@better-auth/drizzle-adapter/relations-v2` 与 `advanced.database.joins: true` 复用关联查询。
 */
const BETTER_AUTH_RELATIONS = defineRelations(authSchema, (r) => ({
  user: {
    accounts: r.many.account({ from: r.user.id, to: r.account.userId }),
    twoFactors: r.many.twoFactor({ from: r.user.id, to: r.twoFactor.userId }),
    passkeys: r.many.passkey({ from: r.user.id, to: r.passkey.userId }),
  },
  account: {
    user: r.one.user({ from: r.account.userId, to: r.user.id }),
  },
  twoFactor: {
    user: r.one.user({ from: r.twoFactor.userId, to: r.user.id }),
  },
  passkey: {
    user: r.one.user({ from: r.passkey.userId, to: r.user.id }),
  },
}))

/**
 * Better Auth 认证底座服务（内置 `scrypt` + `bearer` + PG 18 `generateId: false` + Relations v2 `joins: true`）。
 * 直接依赖 `DbService` 并纳入共享 `CoreAppLayer` 拓扑。
 */
export class AuthService extends Context.Service<AuthService, AuthServiceShape>()(
  '@verluma/api/AuthService',
) {
  static layerLive(
    env: Pick<
      AppEnv,
      'NODE_ENV' | 'APP_PUBLIC_URL' | 'ADMIN_ORIGIN' | 'BETTER_AUTH_SECRET' | 'BETTER_AUTH_URL'
    > &
      Partial<Pick<AppEnv, 'AUTH_DBSC_ENABLED' | 'AUTH_2FA_POLICY' | 'AUTH_2FA_ROLES'>>,
  ) {
    return Layer.effect(
      AuthService,
      Effect.gen(function* () {
        const dbService = yield* DbService
        const clock = yield* Clock.Clock
        const db = dbService.createAdapterDb(BETTER_AUTH_RELATIONS)
        const maybeSessionStore = yield* Effect.serviceOption(SessionStoreService)
        const maybeRedis = yield* Effect.serviceOption(RedisService)
        if (Option.isNone(maybeSessionStore) && Option.isNone(maybeRedis) && isProduction(env)) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            why: '生产环境启用 Better Auth 必须注入 RedisService 或 SessionStoreService，禁止退化到进程内内存会话存储',
          })
        }
        const sessionStore = Option.isSome(maybeSessionStore)
          ? maybeSessionStore.value
          : makeSessionStore(Option.getOrUndefined(maybeRedis), clock)
        const logDrain = Option.getOrUndefined(yield* Effect.serviceOption(LogDrainService))
        const hooks = yield* makeAuthHooks(sessionStore, logDrain, env)
        const adminUrl = new URL(env.ADMIN_ORIGIN)
        const dbsc = createDbsc(
          dbService,
          sessionStore,
          adminUrl.origin,
          env.BETTER_AUTH_SECRET,
          () => clock.currentTimeMillisUnsafe(),
        )
        const credentialAccount = (userId: string) =>
          and(
            eq(accounts.userId, userId),
            eq(accounts.providerId, 'credential'),
            eq(accounts.accountId, userId),
          )
        const invalidPassword = () =>
          new APIError('UNAUTHORIZED', {
            code: 'INVALID_USERNAME_OR_PASSWORD',
            message: '账号或密码错误',
          })
        const adapterConfig = { provider: 'pg', schema: authSchema } as const
        type AuthDb = typeof db
        async function verifyCredentialAndLockUser(
          tx: AuthDb,
          userId: string,
          verifyOptions?: { readonly checkPasskey?: boolean },
        ) {
          const credential = authRequestContext.getStore()?.credential
          const [user] = await tx
            .select({
              twoFactorEnabled: users.twoFactorEnabled,
              mustChangePassword: users.mustChangePassword,
            })
            .from(users)
            .where(and(eq(users.id, userId), eq(users.status, 'active'), isNull(users.deletedAt)))
            .for('share')
          if (!user) {
            if (credential?.kind === 'username') {
              throw invalidPassword()
            }
            throw new APIError('FORBIDDEN', {
              code: 'ACCOUNT_DISABLED',
              message: '账号已被禁用或已删除',
            })
          }
          if (
            (verifyOptions?.checkPasskey || credential?.kind === 'backup-code-rotation') &&
            user.mustChangePassword
          ) {
            const error = appError('PASSWORD_CHANGE_REQUIRED')
            throw new APIError('FORBIDDEN', { code: error.code, message: error.message })
          }
          if (credential?.kind === 'backup-code-rotation' && !user.twoFactorEnabled) {
            throw new APIError('CONFLICT', { message: '两步验证设置已变更，请重新打开设置' })
          }
          if (
            credential?.kind === 'username' &&
            user.twoFactorEnabled &&
            !credential.twoFactorEnabled
          ) {
            throw new APIError('CONFLICT', { message: '两步验证设置已变更，请重新登录' })
          }
          if (credential) {
            const [account] = await tx
              .select({ password: accounts.password })
              .from(accounts)
              .where(credentialAccount(userId))
              .for('share')
            if (!credential.hash || account?.password !== credential.hash) {
              if (credential.kind === 'two-factor') {
                throw new APIError('UNAUTHORIZED', {
                  code: 'INVALID_TWO_FACTOR_COOKIE',
                  message: '两步验证已失效，请重新登录',
                })
              }
              throw invalidPassword()
            }
            credential.userId = userId
          }
        }
        function makeAdapter(options: BetterAuthOptions, connection: AuthDb): DBAdapter {
          const base = drizzleAdapter(connection, adapterConfig)(options)
          const findOne: typeof base.findOne = async <T>(
            input: Parameters<typeof base.findOne>[0],
          ) => {
            const found = await base.findOne<T>(input)
            const credential = authRequestContext.getStore()?.credential
            if (
              input.model === 'user' &&
              credential?.kind === 'username' &&
              input.where.some((clause) => clause.field === 'username') &&
              found &&
              typeof found === 'object' &&
              'twoFactorEnabled' in found
            ) {
              credential.twoFactorEnabled = found.twoFactorEnabled === true
            }
            if (
              input.model === 'twoFactor' &&
              found &&
              typeof found === 'object' &&
              'id' in found &&
              'secret' in found &&
              typeof found.id === 'string' &&
              typeof found.secret === 'string'
            ) {
              const state = authRequestContext.getStore()
              if (state) {
                state.twoFactorReadSecrets ??= new Map()
                state.twoFactorReadSecrets.set(found.id, found.secret)
              }
              if (
                credential?.kind === 'backup-code-rotation' &&
                'backupCodes' in found &&
                typeof found.backupCodes === 'string'
              ) {
                credential.backupCodes = found.backupCodes
              }
            }
            return found
          }
          const update: typeof base.update = async <T>(
            input: Parameters<typeof base.update>[0],
          ) => {
            if (input.model === 'twoFactor') {
              const idClause = input.where.find(
                (clause) => clause.field === 'id' && typeof clause.value === 'string',
              )
              const twoFactorId = typeof idClause?.value === 'string' ? idClause.value : undefined
              const updateObj: Record<string, unknown> = input.update
              const state = authRequestContext.getStore()
              const credential = state?.credential
              if (credential?.kind === 'backup-code-rotation') {
                const userId = state?.sessionUserId
                const backupCodes = credential.backupCodes
                if (!userId || !twoFactorId || backupCodes === undefined) {
                  throw new APIError('CONFLICT', { message: '恢复码凭据已变更，请重试' })
                }
                await requireLiveSession(userId)
                return db.transaction(async (tx) => {
                  // 锁内复核账号和密码版本，条件写入防止并发生成或核销覆盖较新的恢复码。
                  await verifyCredentialAndLockUser(tx, userId)
                  const updated = await drizzleAdapter(
                    tx,
                    adapterConfig,
                  )(options).update<T>({
                    ...input,
                    where: [
                      ...input.where,
                      { field: 'userId', value: userId },
                      { field: 'backupCodes', value: backupCodes },
                    ],
                  })
                  if (!updated) {
                    throw new APIError('CONFLICT', { message: '恢复码凭据已变更，请重试' })
                  }
                  return updated
                })
              }
              if (twoFactorId && ('verified' in updateObj || 'secret' in updateObj)) {
                const expectedSecret = authRequestContext
                  .getStore()
                  ?.twoFactorReadSecrets?.get(twoFactorId)
                const isActivating = updateObj.verified === true
                const isReinitializing =
                  updateObj.verified === false && typeof updateObj.secret === 'string'
                if (isActivating || isReinitializing) {
                  const updated =
                    expectedSecret &&
                    (await base.update<T>({
                      ...input,
                      where: [
                        ...input.where,
                        { field: 'verified', value: false },
                        { field: 'secret', value: expectedSecret },
                      ],
                    }))
                  if (!updated) {
                    throw new APIError('CONFLICT', {
                      message: '两步验证凭据已变更，请重新发起绑定与校验',
                    })
                  }
                  return updated
                }
              }
            }
            return base.update<T>(input)
          }
          return {
            ...base,
            findOne,
            update,
            create: async <T extends Record<string, unknown>, R = T>(
              input: Parameters<typeof base.create<T, R>>[0],
            ) => {
              if (input.model === 'twoFactor') {
                try {
                  return await base.create<T, R>(input)
                } catch (error) {
                  if (isAPIError(error)) {
                    throw error
                  }
                  if (pgUniqueConstraint(mapPgUniqueViolation(error), 'two_factor_user_id_uq')) {
                    throw new APIError('CONFLICT', {
                      message: '两步验证已开启或正在初始化，请勿重复操作',
                    })
                  }
                  // Better Auth 与底层路由分别记录未处理异常，原始 cause 可能包含密钥和恢复码。
                  if (error instanceof DrizzleQueryError) {
                    throw new Error(
                      `两步验证凭据写入失败（SQLSTATE=${pgSqlState(error) ?? 'unknown'}）`,
                    )
                  }
                  throw error
                }
              }
              const credential = authRequestContext.getStore()?.credential
              // 第一步的临时会话与随后写入的登录挑战都必须绑定已校验的密码版本。
              const loginChallenge =
                input.model === 'verification' &&
                credential?.kind === 'username' &&
                typeof input.data.identifier === 'string' &&
                input.data.identifier.startsWith('2fa-') &&
                input.data.value === credential.userId
              if (input.model !== 'passkey' && !loginChallenge) {
                return base.create<T, R>(input)
              }
              const userId = loginChallenge ? input.data.value : input.data.userId
              if (typeof userId !== 'string') {
                throw new APIError('UNAUTHORIZED')
              }
              // Passkey 创建前的活跃会话复核放在 PG 事务与行锁之外，避免持锁期间执行 Redis IO
              if (input.model === 'passkey') {
                await requireLiveSession(userId)
              }
              const persist = async (tx: AuthDb) => {
                await verifyCredentialAndLockUser(tx, userId, {
                  checkPasskey: input.model === 'passkey',
                })
                return drizzleAdapter(tx, adapterConfig)(options).create<T, R>(input)
              }
              return connection === db ? db.transaction(persist) : persist(connection)
            },
          }
        }
        const database: ReturnType<typeof drizzleAdapter> = (options) => {
          // 内部适配器在启动时捕获此引用；端点中的所有 SDK 数据操作都要使用同一事务连接。
          return new Proxy(makeAdapter(options, db), {
            get: (target, field) =>
              Reflect.get(authRequestContext.getStore()?.enrollment?.adapter ?? target, field),
          })
        }
        async function requireLiveSession(userId: string) {
          const store = authRequestContext.getStore()
          const sessionId = store?.sessionId
          const live =
            store && sessionId
              ? await Effect.runPromiseWith(Context.add(store.context, Clock.Clock, clock))(
                  sessionStore.hasActiveSession(sessionId, userId),
                )
              : false
          if (!live) {
            throw new APIError('UNAUTHORIZED', { message: '会话已失效，请重新登录' })
          }
        }

        const secondFactor = twoFactor({ issuer: 'Verluma' })
        const verifyTotp = secondFactor.endpoints.verifyTOTP
        // 登录挑战由 SDK 独立核销。只有已登录的确认操作需要把凭据更新和会话轮换一起提交。
        const verifyEnrollment = async (...args: Parameters<typeof verifyTotp>) => {
          const state = authRequestContext.getStore()
          const userId = state?.sessionUserId
          if (!state || !userId) {
            return verifyTotp(...args)
          }
          const ctx = args[0]?.context
          if (!ctx) {
            throw new APIError('INTERNAL_SERVER_ERROR', { message: '缺少认证上下文' })
          }
          // 在加锁前记录代次，提交后刷盘时再核对，避免事务期间的吊销被轮换覆盖。
          const sessionCreateEpoch = await Effect.runPromiseWith(state.context)(
            sessionStore.getUserEpoch(userId),
          )
          await requireLiveSession(userId)
          const pending: (() => Promise<void>)[] = []
          const sessionOverlay = new Map<string, SessionOverlayEntry>()
          const result = await db
            .transaction(async (tx) => {
              const [allowed] = await tx
                .select({ id: users.id })
                .from(users)
                .where(
                  and(
                    eq(users.id, userId),
                    eq(users.status, 'active'),
                    isNull(users.deletedAt),
                    eq(users.mustChangePassword, false),
                  ),
                )
                .for('update')
              if (!allowed) {
                throw new APIError('FORBIDDEN', { message: '当前账号不能管理两步验证' })
              }
              const enrollment = {
                adapter: makeAdapter(ctx.options, tx),
                afterCommit: pending,
                sessionOverlay,
                assertSessionCreatable: (targetUserId: string) =>
                  verifyCredentialAndLockUser(tx, targetUserId),
              }
              return authRequestContext.run({ ...state, enrollment, sessionCreateEpoch }, () =>
                verifyTotp(...args),
              )
            })
            .catch((error: unknown) => {
              // SDK 可能已在待返回的错误上附加轮换 Cookie，回滚后必须丢弃。
              ctx.setNewSession(null)
              if (isAPIError(error)) {
                throw new APIError(error.status, error.body)
              }
              throw error
            })
          try {
            await sessionStore.flushOverlay(sessionOverlay)
          } catch (error) {
            // 即使 Redis 刷盘失败也要执行权限缓存失效并丢弃轮换 Cookie，防止残留旧 twoFactorEnabled 状态
            await Promise.allSettled(pending.map((action) => action()))
            ctx.setNewSession(null)
            if (isAPIError(error)) {
              throw error
            }
            throw new APIError('INTERNAL_SERVER_ERROR', {
              message: '会话轮换写入失败，请重新登录',
            })
          }
          await Promise.all(pending.map((action) => action()))
          return result
        }
        const auth = betterAuth({
          appName: 'Verluma',
          basePath: '/api/auth',
          baseURL: env.BETTER_AUTH_URL,
          secret: env.BETTER_AUTH_SECRET,
          trustedOrigins: [env.ADMIN_ORIGIN, env.APP_PUBLIC_URL],
          // 关闭未认证用户名探测与绕过 mustChangePassword/审计的 Better Auth 内置变更端点；
          // 登录、登出、会话与两步验证端点保持原样（改密/重置统一走受审计的业务切片）
          disabledPaths: [
            '/sign-in/email',
            '/change-email',
            '/send-verification-email',
            '/verify-email',
            '/is-username-available',
            '/update-user',
            '/change-password',
            '/request-password-reset',
            '/reset-password',
          ],
          database,
          secondaryStorage: sessionStore.secondaryStorage,
          session: {
            storeSessionInDatabase: false,
            expiresIn: SESSION_LIFETIME_SECONDS,
            updateAge: SESSION_UPDATE_AGE_SECONDS,
            additionalFields: {
              deviceBound: { type: 'boolean', required: false, defaultValue: false, input: false },
            },
          },
          verification: {
            storeInDatabase: true,
          },
          advanced: {
            ipAddress: { ipAddressHeaders: [BETTER_AUTH_CLIENT_IP_HEADER], ipv6Subnet: 128 },
            useSecureCookies:
              isProduction(env) || new URL(env.BETTER_AUTH_URL).protocol === 'https:',
            database: {
              // 会话存于 Redis（生成 UUID）；业务/认证 PG 表仍交由 PostgreSQL 18 DEFAULT uuidv7() 生成主键
              generateId: ({ model }) => (model === 'session' ? randomUUID() : false),
              joins: true,
            },
          },
          emailAndPassword: {
            password: {
              verify: async (input) => {
                const valid = await verifyPassword(input)
                const credential = authRequestContext.getStore()?.credential
                if (
                  valid &&
                  (credential?.kind === 'username' || credential?.kind === 'backup-code-rotation')
                ) {
                  credential.hash = input.hash
                }
                return valid
              },
            },
            enabled: true,
            // 后台默认关闭公开自注册，账号由管理员在后台创建；C 端体系后续独立接入
            disableSignUp: true,
          },
          databaseHooks: {
            ...hooks.databaseHooks,
            session: {
              create: {
                before: async (session) => {
                  const state = authRequestContext.getStore()
                  if (!state) {
                    throw new APIError('INTERNAL_SERVER_ERROR', { message: '缺少认证上下文' })
                  }
                  if (state.enrollment) {
                    if (
                      !state.sessionId ||
                      state.sessionUserId !== session.userId ||
                      state.sessionCreateEpoch === undefined ||
                      !state.enrollment.assertSessionCreatable
                    ) {
                      throw new APIError('UNAUTHORIZED', { message: '会话已失效，请重新登录' })
                    }
                    await state.enrollment.assertSessionCreatable(session.userId)
                  } else {
                    const runCtx = Context.add(state.context, Clock.Clock, clock)
                    state.sessionCreateEpoch = await Effect.runPromiseWith(runCtx)(
                      sessionStore.getUserEpoch(session.userId),
                    )
                    await db.transaction((tx) => verifyCredentialAndLockUser(tx, session.userId))
                  }
                  sessionStore.markSessionCreation(state, session, state.sessionCreateEpoch)
                },
                after: async (session) => {
                  const state = authRequestContext.getStore()
                  if (state?.enrollment) {
                    return
                  }
                  const runCtx = Context.add(state?.context ?? Context.empty(), Clock.Clock, clock)
                  const rollbackSession = () =>
                    Effect.runPromiseWith(runCtx)(
                      Effect.uninterruptible(
                        sessionStore
                          .revokeSessionById(session.id, session.userId)
                          // 忽略原因：撤销补偿失败不改变本次认证拒绝结果。
                          .pipe(Effect.ignore),
                      ),
                    )
                  // 写入 Redis 后复核单调会话代次与 PG 凭据/状态，关闭并发改密/重置/全踢时的旧会话存活窗口
                  try {
                    const epochAfter = await Effect.runPromiseWith(runCtx)(
                      sessionStore.getUserEpoch(session.userId),
                    )
                    if (
                      state?.sessionCreateEpoch !== undefined &&
                      epochAfter !== state.sessionCreateEpoch
                    ) {
                      throw new APIError('UNAUTHORIZED', {
                        message: '会话状态已变更，请重新登录',
                      })
                    }
                    await db.transaction((tx) => verifyCredentialAndLockUser(tx, session.userId))
                  } catch (error) {
                    await rollbackSession()
                    throw error
                  }
                },
              },
            },
            verification: {
              delete: {
                before: async (verification) => {
                  const state = authRequestContext.getStore()
                  if (!state || state.twoFactorIdentifier !== verification.identifier) {
                    return
                  }
                  // 上游分开核销挑战和签发会话。核销前记录密码版本，签发时在锁内复核。
                  const [account] = await db
                    .select({ password: accounts.password })
                    .from(accounts)
                    .where(credentialAccount(verification.value))
                  state.credential = { kind: 'two-factor', hash: account?.password ?? undefined }
                },
              },
            },
          },
          hooks: { before: hooks.before },
          // 认证凭证插件：`bearer()` 支持 REST Bearer、`username()` 支持用户名登录、
          // `twoFactor()` 启用 TOTP 两步验证；OpenAPI 插件仅非生产环境挂载，供 Scalar `/doc` 聚合 schema。
          plugins: [
            bearer(),
            username({
              maxUsernameLength: 32,
              usernameValidator: (value) => UsernameSchema.safeParse(value).success,
              usernameNormalization: (value) => value.trim().toLowerCase(),
              validationOrder: { username: 'post-normalization' },
            }),
            {
              ...secondFactor,
              endpoints: {
                ...secondFactor.endpoints,
                verifyTOTP: Object.assign(verifyEnrollment, {
                  path: verifyTotp.path,
                  options: verifyTotp.options,
                }),
              },
            },
            passkey({
              rpID: adminUrl.hostname,
              rpName: 'Verluma',
              origin: adminUrl.origin,
              authenticatorSelection: { userVerification: 'required' },
            }),
            hooks.auditPlugin,
            ...(env.AUTH_DBSC_ENABLED === true
              ? [
                  {
                    id: 'verluma-dbsc',
                    hooks: {
                      after: [
                        {
                          matcher: (ctx) => DBSC_LOGIN_PATHS.has(ctx.path ?? ''),
                          handler: createAuthMiddleware(async (ctx) => {
                            const session = ctx.context.newSession?.session
                            const returned = ctx.context.returned
                            if (
                              !session ||
                              ctx.headers?.get('origin') !== adminUrl.origin ||
                              ctx.headers.has('authorization') ||
                              (returned &&
                                typeof returned === 'object' &&
                                'twoFactorRedirect' in returned &&
                                returned.twoFactorRedirect)
                            ) {
                              return
                            }
                            const offer = dbsc.offerRegistration(session.id)
                            ctx.setHeader('Secure-Session-Registration', offer.registration)
                            ctx.context.responseHeaders?.append('Set-Cookie', offer.cookie)
                          }),
                        },
                      ],
                    },
                  } satisfies BetterAuthPlugin,
                ]
              : []),
            ...(isProduction(env) ? [] : [openAPI({ disableDefaultReference: true })]),
          ],
        })

        const readSession = async (
          headers: Headers,
          disableRefresh: boolean,
          onCookies?: (cookies: string[]) => void,
        ) => {
          const result = await auth.api.getSession({
            headers,
            query: { disableRefresh },
            returnHeaders: true,
          })
          const cookies = result.headers.getSetCookie()
          if (cookies.length > 0 && !headers.has('authorization')) {
            onCookies?.(cookies)
          }
          return normalizeSessionResult(result.response)
        }

        const loadSession = (
          headers: Headers,
          disableRefresh: boolean,
          onCookies?: (cookies: string[]) => void,
        ) =>
          Effect.tryPromise({
            try: () => readSession(headers, disableRefresh, onCookies),
            catch: (cause) =>
              appError('INTERNAL_SERVER_ERROR', undefined, {
                cause,
                why: 'Better Auth 会话解析失败',
              }),
          })

        const resolveSession = Effect.fnUntraced(function* (
          headers: Headers,
          onCookies?: (cookies: string[]) => void,
        ) {
          const session = yield* loadSession(headers, true)
          if (!session) {
            return null
          }
          const access = dbsc.authorize(session.sessionId, session.deviceBound, headers)
          if (!access.allowed) {
            return null
          }
          // 先验设备凭证，再沿用 Better Auth 的滑动续期，避免单凭旧主 Cookie 延长会话。
          const refreshAfter = (SESSION_LIFETIME_SECONDS - SESSION_UPDATE_AGE_SECONDS) * 1000
          const current =
            (onCookies || headers.has('authorization')) &&
            session.expiresAt.epochMilliseconds - refreshAfter <= clock.currentTimeMillisUnsafe()
              ? yield* loadSession(headers, false, onCookies)
              : session
          if (!current || current.sessionId !== session.sessionId) {
            return null
          }
          return {
            ...current,
            expiresAt: current.expiresAt.toString(),
            ...(access.grantExpiresAt !== undefined && {
              deviceGrantExpiresAt: access.grantExpiresAt,
            }),
          }
        })

        async function handleAuth(request: Request, state: AuthRequestState): Promise<Response> {
          const { headers } = request
          const run = Effect.runPromiseWith(state.context)
          const path = new URL(request.url).pathname.replace(/\/+$/, '').toLowerCase()
          if (path === DBSC_REFRESH_PATH && request.method === 'POST') {
            return run(dbsc.refresh(headers), { signal: request.signal })
          }
          if (path === DBSC_REGISTER_PATH && request.method === 'POST') {
            if (!env.AUTH_DBSC_ENABLED || headers.has('authorization')) {
              return new Response(null, { status: 403 })
            }
            const session = await readSession(headers, true)
            return session
              ? run(dbsc.register(session.sessionId, headers), { signal: request.signal })
              : new Response(null, { status: 401 })
          }
          if (
            !INDEPENDENT_AUTH_PATHS.has(path) &&
            (headers.has('cookie') || headers.has('authorization'))
          ) {
            const session = await readSession(headers, true)
            if (
              session &&
              !dbsc.authorize(session.sessionId, session.deviceBound, headers).allowed
            ) {
              return Response.json(
                { code: 'UNAUTHORIZED', message: '当前设备会话凭证已失效，请重新登录' },
                { status: 401, headers: { 'cache-control': 'no-store' } },
              )
            }
            state.sessionId = session?.sessionId
            state.sessionUserId = session?.userId
          }
          // 策略切换前签发的记住设备 Cookie 也不能跳过密码登录后的第二步。
          if (
            hasMandatoryEnrollment(env) &&
            path === '/api/auth/sign-in/username' &&
            headers.has('cookie')
          ) {
            return auth.handler(new Request(request, { headers: stripCookieHeader(headers) }))
          }
          return auth.handler(request)
        }

        return AuthService.of({
          handler: (request, context = Context.empty()) => {
            const state: AuthRequestState = { context }
            return authRequestContext.run(state, () => handleAuth(request, state))
          },
          getSession: resolveSession,
          getSessionBearerOnly: (headers) => resolveSession(stripCookieHeader(headers)),
          hasCredential: hasBetterAuthCredential,
        })
      }),
    )
  }
}
