import { AsyncLocalStorage } from 'node:async_hooks'

import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2'
import { passkey } from '@better-auth/passkey'
import { betterAuth, type BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { verifyPassword } from 'better-auth/crypto'
import { bearer } from 'better-auth/plugins/bearer'
import { openAPI } from 'better-auth/plugins/open-api'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { username } from 'better-auth/plugins/username'
import { and, defineRelations, eq, isNull } from 'drizzle-orm'
import { Clock, Context, Effect, Layer } from 'effect'

import { appError, type AppError } from '#shared/errors'
import { UsernameSchema } from '@verluma/contract'
import { users, sessions, accounts, passkeys, twoFactors, verifications } from '@verluma/db/schema'

import { makeAuthHooks, authRequestContext, BETTER_AUTH_CLIENT_IP_HEADER } from './auth-hooks.ts'
import { DbService } from './db.layer.ts'
import { createDbsc, DBSC_REFRESH_PATH, DBSC_REGISTER_PATH } from './dbsc.ts'
import { isProduction, type AppEnv } from './env.ts'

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
function hasBetterAuthCredential(headers: RawAuthHeaders, mode: 'cookie' | 'bearer'): boolean {
  if (mode === 'bearer') {
    return hasBearerHeader(headers)
  }
  const cookie = headers.cookie
  return (typeof cookie === 'string' && cookie.trim().length > 0) || hasBearerHeader(headers)
}

/** 显式剥离请求头中的 `Cookie`，保证非浏览器 REST 接口只认 Bearer Token */
function stripCookieHeader(headers: Headers): Headers {
  const sanitized = new Headers(headers)
  sanitized.delete('cookie')
  return sanitized
}

/**
 * 严格规范化 Better Auth 会话响应：关键字段（`sessionId`、`userId`、`expiresAt`）任一缺失或非法
 * 一律判定为无效会话返回 `null`，严禁用空字符串占位导致后续按会话踢人或审计记录失真。
 */
function normalizeSessionResult(
  raw: unknown,
): (AuthSessionRecord & { deviceBound: boolean }) | null {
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

  let expiresAt: string | null = null
  if (obj.session.expiresAt instanceof Date) {
    const ms = obj.session.expiresAt.getTime()
    if (Number.isFinite(ms)) {
      expiresAt = Temporal.Instant.fromEpochMilliseconds(ms).toString()
    }
  } else if (typeof obj.session.expiresAt === 'string' && obj.session.expiresAt.trim().length > 0) {
    expiresAt = obj.session.expiresAt
  }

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
  session: sessions,
  account: accounts,
  verification: verifications,
  twoFactor: twoFactors,
  passkey: passkeys,
}

/**
 * Better Auth Drizzle 1.0 Relations v2 关系映射：
 * 供 `@better-auth/drizzle-adapter/relations-v2` 与 `advanced.database.joins: true` 生成单条
 * `LEFT JOIN LATERAL` SQL（将 `getSession` 从 2 次 PG RTT 降为 1 次）。
 */
const BETTER_AUTH_RELATIONS = defineRelations(authSchema, (r) => ({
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
      Partial<Pick<AppEnv, 'AUTH_DBSC_ENABLED'>>,
  ) {
    return Layer.effect(
      AuthService,
      Effect.gen(function* () {
        const dbService = yield* DbService
        const clock = yield* Clock.Clock
        const db = dbService.createAdapterDb(BETTER_AUTH_RELATIONS)
        const hooks = yield* makeAuthHooks()
        const adminUrl = new URL(env.ADMIN_ORIGIN)
        const dbsc = createDbsc(dbService, adminUrl.origin, env.BETTER_AUTH_SECRET, () =>
          clock.currentTimeMillisUnsafe(),
        )
        const loginCredential = new AsyncLocalStorage<{ hash?: string }>()
        const adapterConfig = { provider: 'pg', schema: authSchema } as const
        const database: ReturnType<typeof drizzleAdapter> = (options) => {
          const adapter = drizzleAdapter(db, adapterConfig)(options)
          return {
            ...adapter,
            create: async (input) => {
              const credential = loginCredential.getStore()
              if (input.model !== 'session' || !credential) {
                return adapter.create(input)
              }
              const userId = input.data.userId
              if (!credential.hash || typeof userId !== 'string') {
                throw new APIError('UNAUTHORIZED')
              }
              // 与重置统一先锁用户再锁凭据，签发必须与已校验的密码版本处于同一事务。
              return db.transaction(async (tx) => {
                const [user] = await tx
                  .select({ id: users.id })
                  .from(users)
                  .where(
                    and(eq(users.id, userId), eq(users.status, 'active'), isNull(users.deletedAt)),
                  )
                  .for('share')
                const [account] = await tx
                  .select({ password: accounts.password })
                  .from(accounts)
                  .where(
                    and(
                      eq(accounts.userId, userId),
                      eq(accounts.providerId, 'credential'),
                      eq(accounts.accountId, userId),
                    ),
                  )
                  .for('share')
                if (!user || account?.password !== credential.hash) {
                  throw new APIError('UNAUTHORIZED')
                }
                return drizzleAdapter(tx, adapterConfig)(options).create(input)
              })
            },
          }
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
          session: {
            expiresIn: SESSION_LIFETIME_SECONDS,
            updateAge: SESSION_UPDATE_AGE_SECONDS,
            additionalFields: {
              deviceBound: { type: 'boolean', required: false, defaultValue: false, input: false },
            },
          },
          advanced: {
            ipAddress: { ipAddressHeaders: [BETTER_AUTH_CLIENT_IP_HEADER], ipv6Subnet: 128 },
            useSecureCookies:
              isProduction(env) || new URL(env.BETTER_AUTH_URL).protocol === 'https:',
            database: {
              // 交由 PostgreSQL 18 DEFAULT uuidv7() 生成主键；
              // 配合 `@better-auth/drizzle-adapter/relations-v2` 与 `BETTER_AUTH_RELATIONS` 启用单 SQL JOIN
              generateId: false,
              joins: true,
            },
          },
          emailAndPassword: {
            password: {
              verify: async (input) => {
                const valid = await verifyPassword(input)
                const credential = loginCredential.getStore()
                if (valid && credential) {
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
            bearer(),
            username({
              maxUsernameLength: 32,
              usernameValidator: (value) => UsernameSchema.safeParse(value).success,
              usernameNormalization: (value) => value.trim().toLowerCase(),
              validationOrder: { username: 'post-normalization' },
            }),
            twoFactor({ issuer: 'Verluma' }),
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
          const expiresAt = Temporal.Instant.from(session.expiresAt)
          const refreshAfter = (SESSION_LIFETIME_SECONDS - SESSION_UPDATE_AGE_SECONDS) * 1000
          const current =
            (onCookies || headers.has('authorization')) &&
            expiresAt.epochMilliseconds - refreshAfter <= clock.currentTimeMillisUnsafe()
              ? yield* loadSession(headers, false, onCookies)
              : session
          if (!current || current.sessionId !== session.sessionId) {
            return null
          }
          return access.grantExpiresAt !== undefined
            ? { ...current, deviceGrantExpiresAt: access.grantExpiresAt }
            : current
        })

        async function handleAuth(
          request: Request,
          context: Context.Context<never>,
        ): Promise<Response> {
          const { headers } = request
          const run = Effect.runPromiseWith(context)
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
          }
          return path === '/api/auth/sign-in/username'
            ? loginCredential.run({}, () => auth.handler(request))
            : auth.handler(request)
        }

        return AuthService.of({
          handler: (request, context = Context.empty()) =>
            authRequestContext.run(context, () => handleAuth(request, context)),
          getSession: resolveSession,
          getSessionBearerOnly: (headers) => resolveSession(stripCookieHeader(headers)),
          hasCredential: hasBetterAuthCredential,
        })
      }),
    )
  }

  /** 对称测试 Stub Layer：支持自定义 Cookie/Bearer 会话夹具及多条 Set-Cookie 透传验证 */
  static layerStub(config?: {
    readonly sessionsByCookie?: Readonly<Record<string, AuthSessionRecord>>
    readonly sessionsByBearer?: Readonly<Record<string, AuthSessionRecord>>
    readonly handler?: (request: Request) => Promise<Response>
  }) {
    const cookieSessions = config?.sessionsByCookie ?? {}
    const bearerSessions = config?.sessionsByBearer ?? {}

    const resolveSession = (headers: Headers): Effect.Effect<AuthSessionRecord | null, AppError> =>
      Effect.sync(() => {
        const authHeader = headers.get('authorization')
        if (authHeader?.toLowerCase().startsWith('bearer ')) {
          const token = authHeader.slice(7).trim()
          return bearerSessions[token] ?? null
        }

        const cookieHeader = headers.get('cookie')
        if (cookieHeader) {
          for (const [token, session] of Object.entries(cookieSessions)) {
            if (cookieHeader.includes(token)) {
              return session
            }
          }
        }
        return null
      })

    const defaultHandler = async (request: Request): Promise<Response> => {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/ok')) {
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname.endsWith('/open-api/generate-schema') && request.method === 'GET') {
        return new Response(
          JSON.stringify({
            openapi: '3.1.0',
            info: {
              title: 'Verluma 认证服务（Better Auth）',
              description: 'Better Auth 认证服务 OpenAPI 3.1 快照（测试 Stub）',
              version: '1.0.0',
            },
            paths: {
              '/sign-in/username': { post: { summary: '用户名密码登录' } },
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      if (url.pathname.endsWith('/sign-in/username') && request.method === 'POST') {
        const headers = new Headers({ 'content-type': 'application/json' })
        headers.append(
          'set-cookie',
          'better-auth.session_token=stub-session-1; Path=/; HttpOnly; SameSite=Lax',
        )
        headers.append('set-cookie', 'verluma.csrf=stub-csrf-1; Path=/; SameSite=Lax')
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
      }
      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    }

    return Layer.succeed(
      AuthService,
      AuthService.of({
        handler: config?.handler ?? defaultHandler,
        getSession: resolveSession,
        getSessionBearerOnly: (headers) => resolveSession(stripCookieHeader(headers)),
        hasCredential: hasBetterAuthCredential,
      }),
    )
  }
}
