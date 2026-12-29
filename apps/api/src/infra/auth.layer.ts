import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { passkey } from '@better-auth/passkey'
import {
  betterAuth,
  type Auth,
  type BetterAuthOptions,
  type BetterAuthPlugin,
  type DBAdapter,
} from 'better-auth'
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { verifyPassword } from 'better-auth/crypto'
import type { DpopReplayAuthContext } from 'better-auth/oauth2'
import { bearer } from 'better-auth/plugins/bearer'
import { openAPI } from 'better-auth/plugins/open-api'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { username } from 'better-auth/plugins/username'
import { and, defineRelations, DrizzleQueryError, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import { Clock, Context, Effect, Layer, Option } from 'effect'

import { appError, type AppError, CapacityUnavailable } from '#shared/errors'
import { hasMandatoryEnrollment } from '#shared/two-factor-policy'
import { UsernameSchema } from '@verluma/contract'
import { users, accounts, passkeys, sessions, twoFactors, verifications } from '@verluma/db/schema'

import {
  makeAuthHooks,
  authRequestContext,
  type AuthRequestState,
  BETTER_AUTH_CLIENT_IP_HEADER,
} from './auth-hooks.ts'
import { makeAuthRateLimitStorage } from './auth-rate-limit.ts'
import {
  DbService,
  type DbServiceShape,
  mapPgUniqueViolation,
  pgSqlState,
  pgUniqueConstraint,
} from './db.layer.ts'
import { createDbsc, DBSC_REFRESH_PATH, DBSC_REGISTER_PATH } from './dbsc.ts'
import { isProduction, type AppEnv } from './env.ts'
import { LogDrainService } from './log-drain.layer.ts'
import { RedisService } from './redis.layer.ts'
import { parseSessionExpiry } from './session-expiry.ts'
import { makeSessionStore, SessionStoreService } from './session-store.ts'

const DBSC_LOGIN_PATHS = new Set([
  '/enterprise/complete',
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

/** 裁剪模块未安装或未启用时，核心不加载其表、协议端点和密钥。 */
export interface AuthContribution {
  readonly plugins: readonly BetterAuthPlugin[]
  readonly schema: Readonly<Record<string, PgTable>>
  readonly disabledPaths: readonly string[]
  readonly discoveryPaths: readonly string[]
  readonly protocolPaths: readonly string[]
  readonly route: (
    path: string,
  ) => 'public' | 'protocol' | 'browser' | 'consent' | 'authorize' | 'login' | 'blocked' | undefined
  readonly adapt: (base: DBAdapter, db: Pick<DbServiceShape['adapterDb'], 'update'>) => DBAdapter
  readonly verifier?: (auth: {
    options: BetterAuthOptions
    $context: Promise<
      Pick<Awaited<Auth['$context']>, 'baseURL' | 'getPlugin'> & DpopReplayAuthContext
    >
  }) => (token: string) => Promise<unknown>
}

export interface AuthServiceShape {
  readonly discoveryPaths?: readonly string[]
  readonly protocolPaths?: readonly string[]
  readonly verifyMcpToken?: (token: string) => Promise<unknown>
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
function normalizeSessionResult(raw: unknown, state: AuthRequestState) {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const obj = raw as {
    readonly session?: {
      readonly id?: unknown
      readonly expiresAt?: unknown
      readonly createdAt?: unknown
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
  const createdAt = parseSessionExpiry(obj.session.createdAt)
  const lastActiveAt = parseSessionExpiry(state.lastActiveAt)
  if (!expiresAt || !createdAt || !lastActiveAt) {
    return null
  }

  return {
    sessionId: obj.session.id,
    deviceBound: state.deviceBound !== false,
    userId: obj.user.id,
    email: obj.user.email ?? null,
    name: obj.user.name,
    expiresAt,
    createdAt,
    lastActiveAt,
  }
}

// 仅供 Better Auth 签发与续期，Passkey 登录会直接把创建结果写入响应。
const issuedSessionFields = {
  id: sessions.id,
  userId: sessions.userId,
  token: sessions.token,
  expiresAt: sessions.expiresAt,
  createdAt: sessions.createdAt,
  updatedAt: sessions.updatedAt,
  ipAddress: sessions.ipAddress,
  userAgent: sessions.userAgent,
}

const authSchema = {
  user: users,
  session: sessions,
  account: accounts,
  verification: verifications,
  twoFactor: twoFactors,
  passkey: passkeys,
}

/**
 * Better Auth Drizzle 1.0 Relations v2 关系映射：
 * 供 `@better-auth/drizzle-adapter/relations-v2` 与 `advanced.database.joins: true` 复用关联查询。
 */
function authRelations(schema: typeof authSchema) {
  return defineRelations(schema, (r) => ({
    user: {
      sessions: r.many.session({ from: r.user.id, to: r.session.userId }),
      accounts: r.many.account({ from: r.user.id, to: r.account.userId }),
      twoFactors: r.many.twoFactor({ from: r.user.id, to: r.twoFactor.userId }),
      passkeys: r.many.passkey({ from: r.user.id, to: r.passkey.userId }),
    },
    session: {
      user: r.one.user({ from: r.session.userId, to: r.user.id }),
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
}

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
      Partial<
        Pick<
          AppEnv,
          | 'AUTH_DBSC_ENABLED'
          | 'AUTH_2FA_POLICY'
          | 'AUTH_2FA_ROLES'
          | 'AUTH_SESSION_IDLE_SECONDS'
          | 'AUTH_SESSION_MAX_SECONDS'
        >
      >,
    extension?: AuthContribution,
  ) {
    return Layer.effect(
      AuthService,
      Effect.gen(function* () {
        const dbService = yield* DbService
        const clock = yield* Clock.Clock
        if (
          extension &&
          Object.keys(extension.schema).some((key) => Object.hasOwn(authSchema, key))
        ) {
          throw new Error('认证扩展不能覆盖核心认证模型')
        }
        const schema = { ...authSchema, ...extension?.schema }
        const db = dbService.createAdapterDb(authRelations(schema))
        const maybeSessionStore = yield* Effect.serviceOption(SessionStoreService)
        const maybeRedis = yield* Effect.serviceOption(RedisService)
        if (Option.isNone(maybeRedis) && isProduction(env)) {
          return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
            why: '生产环境启用 Better Auth 必须提供跨实例共享限流存储',
          })
        }
        const sessionStore = Option.isSome(maybeSessionStore)
          ? maybeSessionStore.value
          : makeSessionStore(dbService, clock, env)
        const { limits } = sessionStore
        const updateAge = Math.floor(limits.max / 2)
        const logDrain = Option.getOrUndefined(yield* Effect.serviceOption(LogDrainService))
        const hooks = yield* makeAuthHooks(sessionStore, logDrain, env, extension)
        const adminUrl = new URL(env.ADMIN_ORIGIN)
        const dbsc = createDbsc(sessionStore, adminUrl.origin, env.BETTER_AUTH_SECRET, () =>
          clock.currentTimeMillisUnsafe(),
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
        const adapterConfig = { provider: 'pg', schema } as const
        type AuthDb = typeof db
        async function verifyCredentialAndLockUser(
          tx: AuthDb,
          userId: string,
          verifyOptions?: {
            readonly checkPasskey?: boolean
            readonly login?: boolean
            readonly challenge?: boolean
          },
        ) {
          const state = authRequestContext.getStore()
          const credential = state?.credential
          const enterprise = state?.enterpriseLogin
          if (verifyOptions?.login && enterprise && !(await enterprise.verify(tx, userId))) {
            throw invalidPassword()
          }
          const [user] = await tx
            .select({
              sessionEpoch: users.sessionEpoch,
              enterpriseManaged: users.enterpriseManaged,
              isSuperAdmin: users.isSuperAdmin,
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
          // 托管账号每次登录必须复核外部来源，企业登录也不能代替应急管理员的本地凭据。
          if (
            verifyOptions?.login &&
            (enterprise
              ? user.isSuperAdmin ||
                enterprise.twoFactorEnabled !== user.twoFactorEnabled ||
                (user.twoFactorEnabled &&
                  !verifyOptions.challenge &&
                  credential?.kind !== 'two-factor')
              : user.enterpriseManaged)
          ) {
            throw invalidPassword()
          }
          if (verifyOptions?.login) {
            const version = state?.loginVersion
            if (!version || version.userId !== userId || version.epoch !== user.sessionEpoch) {
              throw new APIError('UNAUTHORIZED', { message: '会话状态已变更，请重新登录' })
            }
            if (version.passkeyId) {
              const [key] = await tx
                .select({ id: passkeys.id })
                .from(passkeys)
                .where(and(eq(passkeys.id, version.passkeyId), eq(passkeys.userId, userId)))
                .for('share')
              if (!key) {
                throw new APIError('UNAUTHORIZED', { message: '通行密钥已失效，请重新登录' })
              }
            }
            if (credential?.kind === 'two-factor') {
              const [factor] = await tx
                .select({ id: twoFactors.id, secret: twoFactors.secret })
                .from(twoFactors)
                .where(and(eq(twoFactors.userId, userId), eq(twoFactors.verified, true)))
                .for('share')
              if (
                !user.twoFactorEnabled ||
                !factor ||
                state.twoFactorReadSecrets?.get(factor.id) !== factor.secret
              ) {
                throw new APIError('UNAUTHORIZED', { message: '两步验证已失效，请重新登录' })
              }
            }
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
          if (credential && !(enterprise && credential.kind === 'two-factor')) {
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
          const adapter = drizzleAdapter(connection, adapterConfig)(options)
          const base = extension?.adapt(adapter, connection) ?? adapter
          const findOne: typeof base.findOne = async <T>(
            input: Parameters<typeof base.findOne>[0],
          ) => {
            const found = await base.findOne<T>(input)
            const state = authRequestContext.getStore()
            const credential = state?.credential
            if (
              state &&
              input.model === 'session' &&
              found &&
              typeof found === 'object' &&
              'deviceBound' in found
            ) {
              if (
                !('expiresAt' in found) ||
                !(found.expiresAt instanceof Date) ||
                !('createdAt' in found) ||
                !(found.createdAt instanceof Date) ||
                ('lastActiveAt' in found &&
                  found.lastActiveAt != null &&
                  !(found.lastActiveAt instanceof Date))
              ) {
                return null
              }
              const lastActiveAt =
                'lastActiveAt' in found && found.lastActiveAt instanceof Date
                  ? found.lastActiveAt
                  : found.createdAt
              if (
                !(
                  limits.expiresAt(
                    found.createdAt.getTime(),
                    lastActiveAt.getTime(),
                    found.expiresAt.getTime(),
                  ) > clock.currentTimeMillisUnsafe()
                )
              ) {
                return null
              }
              // 复读或续期时设备可能刚完成绑定，禁止复用首次读取时核准的旧权限。
              if (
                state.sessionId &&
                (!('id' in found) ||
                  found.id !== state.sessionId ||
                  found.deviceBound !== state.deviceBound)
              ) {
                return null
              }
              state.lastActiveAt = lastActiveAt
              state.deviceBound = found.deviceBound !== false
            }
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
            if (input.model === 'session') {
              // 仅允许 SDK 按令牌续期。先锁行再取数据库时钟，避免在等待行锁期间过期的会话被续活。
              const [where] = input.where
              const { expiresAt, updatedAt } = input.update
              if (
                input.where.length !== 1 ||
                where?.field !== 'token' ||
                typeof where.value !== 'string' ||
                !(expiresAt instanceof Date) ||
                !(updatedAt instanceof Date)
              ) {
                return null
              }
              const locked = connection.$with('locked_session').as(
                connection
                  .select({
                    id: sessions.id,
                    expiresAt: limits.deadline.as('deadline'),
                    deviceBound: sessions.deviceBound,
                  })
                  .from(sessions)
                  .where(eq(sessions.token, where.value))
                  .for('update'),
              )
              const active = connection
                .select({ id: locked.id })
                .from(locked)
                .where(
                  and(
                    gt(locked.expiresAt, sql`clock_timestamp()`),
                    eq(locked.deviceBound, authRequestContext.getStore()?.deviceBound === true),
                  ),
                )
              const [updated] = await connection
                .with(locked)
                .update(sessions)
                // SDK 自行换发 Cookie 不代表用户在操作，不能刷新闲置计时。
                .set({
                  expiresAt: sql`least(${expiresAt.toISOString()}::timestamptz, ${sessions.createdAt} + ${limits.max} * interval '1 second')`,
                })
                .where(inArray(sessions.id, active))
                .returning(issuedSessionFields)
              return (updated ?? null) as T | null
            }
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
                return db.transaction(async (tx) => {
                  // 锁内复核账号和密码版本，条件写入防止并发生成或核销覆盖较新的恢复码。
                  await verifyCredentialAndLockUser(tx, userId)
                  await lockLiveSession(tx, userId)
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
              // 第一步与随后的登录挑战均绑定账号代次及对应的凭据证明。
              const login = authRequestContext.getStore()
              const loginChallenge =
                input.model === 'verification' &&
                typeof input.data.identifier === 'string' &&
                input.data.identifier.startsWith('2fa-') &&
                (login?.enterpriseLogin
                  ? input.data.identifier.startsWith('2fa-enterprise-') &&
                    input.data.value === login.loginVersion?.userId
                  : credential?.kind === 'username' && input.data.value === credential.userId)
              if (input.model !== 'passkey' && input.model !== 'session' && !loginChallenge) {
                return base.create<T, R>(input)
              }
              const userId = loginChallenge ? input.data.value : input.data.userId
              if (typeof userId !== 'string') {
                throw new APIError('UNAUTHORIZED')
              }
              const persist = async (tx: AuthDb) => {
                const state = authRequestContext.getStore()
                if (input.model === 'session' && state?.enrollment) {
                  if (state.sessionUserId !== userId || tx === db) {
                    throw new APIError('UNAUTHORIZED', { message: '会话已失效，请重新登录' })
                  }
                } else {
                  await verifyCredentialAndLockUser(tx, userId, {
                    checkPasskey: input.model === 'passkey',
                    login: input.model === 'session' || loginChallenge,
                    challenge: loginChallenge,
                  })
                }
                if (input.model === 'passkey') {
                  await lockLiveSession(tx, userId)
                }
                return drizzleAdapter(
                  tx,
                  adapterConfig,
                )(options).create<T, R>(
                  input.model === 'session'
                    ? { ...input, select: Object.keys(issuedSessionFields) }
                    : input,
                )
              }
              return connection === db ? db.transaction(persist) : persist(connection)
            },
          }
        }
        const database: ReturnType<typeof drizzleAdapter> = (options) => {
          // 内部适配器在启动时捕获此引用；端点中的所有 SDK 数据操作都要使用同一事务连接。
          return new Proxy(makeAdapter(options, db), {
            get(target, field) {
              const active = authRequestContext.getStore()?.enrollment?.adapter ?? target
              const method = Reflect.get(active, field)
              if (typeof method !== 'function') {
                return method
              }
              return (...args: unknown[]) => {
                const result = Reflect.apply(method, active, args)
                if (!(result instanceof Promise)) {
                  return result
                }
                // SDK 会打印未处理的异常。Drizzle 原始查询和绑定值可能包含会话令牌。
                return result.catch((error: unknown) => {
                  if (error instanceof DrizzleQueryError) {
                    throw new Error(
                      `认证数据库操作失败（SQLSTATE=${pgSqlState(error) ?? 'unknown'}）`,
                    )
                  }
                  throw error
                })
              }
            },
          })
        }
        async function lockLiveSession(tx: AuthDb, userId: string) {
          const state = authRequestContext.getStore()
          const [live] =
            state?.sessionId && state.sessionUserId === userId
              ? await tx
                  .select({ expiresAt: limits.deadline })
                  .from(sessions)
                  .where(
                    and(
                      eq(sessions.id, state.sessionId),
                      eq(sessions.userId, userId),
                      eq(sessions.deviceBound, state.deviceBound === true),
                    ),
                  )
                  .for('update')
              : []
          if (!live || live.expiresAt.getTime() <= clock.currentTimeMillisUnsafe()) {
            throw new APIError('UNAUTHORIZED', { message: '会话已失效，请重新登录' })
          }
        }

        const secondFactor = twoFactor({ issuer: 'Verluma' })
        // 无密码模式仅在首次绑定的锁内调用。其余端点保留原有口令校验和原始请求 schema。
        const managedEnable =
          extension?.route('/enterprise/complete') === 'login'
            ? twoFactor({ issuer: 'Verluma', allowPasswordless: true }).endpoints.enableTwoFactor
            : undefined
        const { verifyTOTP, disableTwoFactor, enableTwoFactor } = secondFactor.endpoints
        // 登录挑战由 SDK 独立核销。已登录的启用、确认与关闭在同一连接锁定原会话并更新凭据。
        async function withEnrollment<A>(
          ctx: NonNullable<Parameters<typeof verifyTOTP>[0]>['context'],
          run: () => Promise<A>,
        ) {
          const state = authRequestContext.getStore()
          const userId = state?.sessionUserId
          if (!state || !userId) {
            return run()
          }
          if (!ctx) {
            throw new APIError('INTERNAL_SERVER_ERROR', { message: '缺少认证上下文' })
          }
          const pending: (() => Promise<void>)[] = []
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
                    state.managedEnrollment
                      ? and(eq(users.enterpriseManaged, true), eq(users.twoFactorEnabled, false))
                      : undefined,
                  ),
                )
                .for('update')
              if (!allowed) {
                throw new APIError('FORBIDDEN', { message: '当前账号不能管理两步验证' })
              }
              await lockLiveSession(tx, userId)
              const enrollment = {
                adapter: makeAdapter(ctx.options, tx),
                afterCommit: pending,
              }
              return authRequestContext.run({ ...state, enrollment }, run)
            })
            .catch((error: unknown) => {
              // SDK 可能已在待返回的错误上附加轮换 Cookie，回滚后必须丢弃。
              ctx.setNewSession(null)
              if (isAPIError(error)) {
                throw new APIError(error.status, error.body)
              }
              throw error
            })
          await Promise.all(pending.map((action) => action()))
          return result
        }
        const rest = bearer()
        if (extension) {
          // 协议凭证不能由 bearer() 转成管理台会话 Cookie。
          for (const hook of rest.hooks.before) {
            const matches = hook.matcher.bind(hook)
            hook.matcher = (ctx) => !extension.route(ctx.path ?? '') && matches(ctx)
          }
        }
        const auth = betterAuth({
          appName: 'Verluma',
          basePath: '/api/auth',
          baseURL: env.BETTER_AUTH_URL,
          secret: env.BETTER_AUTH_SECRET,
          trustedOrigins: [env.ADMIN_ORIGIN, env.APP_PUBLIC_URL],
          // 关闭未认证用户名探测与绕过 mustChangePassword/审计的 Better Auth 内置变更端点；
          // 改密、重置与在线设备列表统一走受审计的业务切片。
          disabledPaths: [
            ...(extension?.disabledPaths ?? []),
            '/sign-in/email',
            '/change-email',
            '/send-verification-email',
            '/verify-email',
            '/is-username-available',
            '/update-user',
            // 在线设备列表由业务接口投影，禁止 SDK 列出令牌或直接编辑会话。
            '/list-sessions',
            '/update-session',
            '/change-password',
            '/request-password-reset',
            '/reset-password',
          ],
          database,
          rateLimit: {
            enabled: isProduction(env),
            ...(Option.isSome(maybeRedis) && {
              customStorage: makeAuthRateLimitStorage(maybeRedis.value),
            }),
          },
          session: {
            cookieCache: { enabled: false },
            expiresIn: limits.max,
            updateAge,
            additionalFields: {
              lastActiveAt: {
                type: 'date',
                required: false,
                input: false,
                returned: false,
              },
              deviceBound: {
                type: 'boolean',
                required: false,
                defaultValue: false,
                input: false,
                returned: false,
              },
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
              generateId: false,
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
          databaseHooks: hooks.databaseHooks,
          hooks: { before: hooks.before },
          // 认证凭证插件：`bearer()` 支持 REST Bearer、`username()` 支持用户名登录、
          // `twoFactor()` 启用 TOTP 两步验证；OpenAPI 插件仅非生产环境挂载，供 Scalar `/doc` 聚合 schema。
          plugins: [
            {
              ...rest,
              hooks: {
                ...rest.hooks,
                after: rest.hooks.after.map((hook) => ({
                  ...hook,
                  matcher: () =>
                    !authRequestContext.getStore()?.enterpriseLogin &&
                    !authRequestContext.getStore()?.managedEnrollment,
                })),
              },
            },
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
                enableTwoFactor: Object.assign(
                  (...args: Parameters<typeof enableTwoFactor>) =>
                    withEnrollment(args[0]?.context, () =>
                      managedEnable && authRequestContext.getStore()?.managedEnrollment
                        ? managedEnable(...args)
                        : enableTwoFactor(...args),
                    ),
                  { path: enableTwoFactor.path, options: enableTwoFactor.options },
                ),
                verifyTOTP: Object.assign(
                  (...args: Parameters<typeof verifyTOTP>) =>
                    withEnrollment(args[0]?.context, () => verifyTOTP(...args)),
                  { path: verifyTOTP.path, options: verifyTOTP.options },
                ),
                disableTwoFactor: Object.assign(
                  (...args: Parameters<typeof disableTwoFactor>) =>
                    withEnrollment(args[0]?.context, () => disableTwoFactor(...args)),
                  { path: disableTwoFactor.path, options: disableTwoFactor.options },
                ),
              },
            },
            passkey({
              rpID: adminUrl.hostname,
              rpName: 'Verluma',
              origin: adminUrl.origin,
              authenticatorSelection: { userVerification: 'required' },
            }),
            hooks.revocationPlugin,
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
            ...(extension?.plugins ?? []),
            ...(isProduction(env) ? [] : [openAPI({ disableDefaultReference: true })]),
          ],
        })

        type ApprovedSession = Pick<
          NonNullable<ReturnType<typeof normalizeSessionResult>>,
          'sessionId' | 'deviceBound'
        >
        const readSession = async (
          headers: Headers,
          approved?: ApprovedSession,
          onCookies?: (cookies: string[]) => void,
        ) => {
          // 绑定标记仅在本次 SDK 读取时由适配器传回。对外 session 响应不包含任何设备内部字段。
          const state: AuthRequestState = {
            context: Context.empty(),
            sessionId: approved?.sessionId,
            deviceBound: approved?.deviceBound,
          }
          const result = await authRequestContext
            .run(state, () =>
              auth.api.getSession({
                headers,
                query: { disableRefresh: !approved },
                returnHeaders: true,
              }),
            )
            .catch((error: unknown) => {
              if (isAPIError(error) && error.statusCode === 401) {
                return null
              }
              throw error
            })
          if (!result) {
            return null
          }
          const cookies = result.headers.getSetCookie()
          if (cookies.length > 0 && !headers.has('authorization')) {
            onCookies?.(cookies)
          }
          return normalizeSessionResult(result.response, state)
        }

        const loadSession = (
          headers: Headers,
          approved?: ApprovedSession,
          onCookies?: (cookies: string[]) => void,
        ) =>
          Effect.tryPromise({
            try: () => readSession(headers, approved, onCookies),
            catch: (cause) =>
              appError('INTERNAL_SERVER_ERROR', undefined, {
                cause,
                why: 'Better Auth 会话解析失败',
              }),
          })

        const resolveSession = Effect.fnUntraced(function* (
          headers: Headers,
          onCookies?: (cookies: string[]) => void,
          bearerOnly = false,
        ) {
          const session = yield* loadSession(headers)
          if (!session) {
            return null
          }
          const access = dbsc.authorize(session.sessionId, session.deviceBound, headers)
          if (!access.allowed) {
            return null
          }
          // 先验设备凭证，再沿用 Better Auth 的滑动续期，避免单凭旧主 Cookie 延长会话。
          const refreshAfter = (limits.max - updateAge) * 1000
          const current =
            (onCookies || headers.has('authorization')) &&
            session.expiresAt.epochMilliseconds <
              session.createdAt.epochMilliseconds + limits.max * 1000 - 1000 &&
            session.expiresAt.epochMilliseconds - refreshAfter <= clock.currentTimeMillisUnsafe()
              ? yield* loadSession(headers, session, onCookies)
              : session
          if (!current || current.sessionId !== session.sessionId) {
            return null
          }
          // SSE 及后台轮询不能替用户续期，客户端只报告交互发生，时间取服务端时钟。
          const now = clock.currentTimeMillisUnsafe()
          const active = (onCookies || bearerOnly) && headers.get('x-verluma-activity') === '1'
          const expiresAt =
            active && now - current.lastActiveAt.epochMilliseconds >= 30_000
              ? yield* sessionStore.recordActivity(
                  current.sessionId,
                  current.userId,
                  current.deviceBound,
                )
              : Temporal.Instant.fromEpochMilliseconds(
                  limits.expiresAt(
                    current.createdAt.epochMilliseconds,
                    current.lastActiveAt.epochMilliseconds,
                    current.expiresAt.epochMilliseconds,
                  ),
                )
          if (!expiresAt || expiresAt.epochMilliseconds <= now) {
            return null
          }
          return {
            sessionId: current.sessionId,
            userId: current.userId,
            name: current.name,
            email: current.email,
            expiresAt: expiresAt.toString(),
            ...(access.grantExpiresAt !== undefined && {
              deviceGrantExpiresAt: access.grantExpiresAt,
            }),
          }
        })

        async function handleAuth(request: Request, state: AuthRequestState): Promise<Response> {
          const { headers } = request
          const run = Effect.runPromiseWith(state.context)
          const path = new URL(request.url).pathname.replace(/\/+$/, '').toLowerCase()
          const mode = extension?.route(path.replace(/^\/api\/auth\//, '/'))
          if (mode === 'blocked') {
            return new Response(null, { status: 404 })
          }
          if (mode === 'public' || mode === 'protocol') {
            const protocolHeaders = stripCookieHeader(headers)
            if (mode === 'public') {
              protocolHeaders.delete('authorization')
            }
            return auth.handler(new Request(request, { headers: protocolHeaders }))
          }
          if (mode && headers.has('authorization')) {
            return new Response(null, { status: 401 })
          }
          if (path === DBSC_REFRESH_PATH && request.method === 'POST') {
            return run(dbsc.refresh(headers), { signal: request.signal })
          }
          if (path === DBSC_REGISTER_PATH && request.method === 'POST') {
            if (!env.AUTH_DBSC_ENABLED || headers.has('authorization')) {
              return new Response(null, { status: 403 })
            }
            const session = await readSession(headers)
            return session
              ? run(dbsc.register(session.sessionId, headers), { signal: request.signal })
              : new Response(null, { status: 401 })
          }
          if (
            !INDEPENDENT_AUTH_PATHS.has(path) &&
            (headers.has('cookie') || headers.has('authorization'))
          ) {
            const session = await readSession(headers)
            if (
              session &&
              !dbsc.authorize(session.sessionId, session.deviceBound, headers).allowed
            ) {
              return Response.json(
                { code: 'UNAUTHORIZED', message: '当前设备会话凭证已失效，请重新登录' },
                { status: 401, headers: { 'cache-control': 'no-store' } },
              )
            }
            state.deviceBound = session?.deviceBound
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
          ...(extension && {
            discoveryPaths: extension.discoveryPaths,
            protocolPaths: extension.protocolPaths,
            ...(extension.verifier && { verifyMcpToken: extension.verifier(auth) }),
          }),
          handler: (request, context = Context.empty()) => {
            const state: AuthRequestState = { context }
            return authRequestContext
              .run(state, () => handleAuth(request, state))
              .catch((error: unknown) => {
                if (error instanceof CapacityUnavailable) {
                  return Response.json(
                    { code: 'SERVICE_UNAVAILABLE', message: '认证服务暂时不可用，请稍后重试' },
                    { status: 503, headers: { 'cache-control': 'no-store' } },
                  )
                }
                throw error
              })
          },
          getSession: resolveSession,
          getSessionBearerOnly: (headers) =>
            resolveSession(stripCookieHeader(headers), undefined, true),
          hasCredential: hasBetterAuthCredential,
        })
      }),
    )
  }
}
