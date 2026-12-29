import { createHash, randomBytes } from 'node:crypto'

import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { Context, Effect, Option } from 'effect'
import { z } from 'zod'

import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import type { EnterpriseMapping } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import type { enterpriseConnectors } from '@verluma/db/schema'

import { hasDepartmentScope } from '../composition/scope-mode.gen.ts'
import { AuditService } from './audit.layer.ts'
import { authRequestContext, type AuthRequestState } from './auth-hooks.ts'
import type { AuthContribution } from './auth.layer.ts'
import { AuthzService } from './authz.layer.ts'
import { DbService } from './db.layer.ts'
import { loadEnterpriseConfig } from './enterprise-config.ts'
import { openCredentials, type EnterpriseCredentials } from './enterprise-credentials.ts'
import { authorizationUrl, exchangeLoginCode } from './enterprise-login-provider.ts'
import { prepareReplacement, submitReplacement } from './enterprise-recovery.ts'
import type { AppEnv } from './env.ts'
import { RedisService } from './redis.layer.ts'
import { SessionStoreService } from './session-store.ts'

interface Source {
  connector: typeof enterpriseConnectors.$inferSelect
  mapping: EnterpriseMapping
  approvedVersion: bigint
}
type Binding = {
  enterpriseManaged: boolean
  twoFactorEnabled: boolean
  userId: string
  epoch: number
  bindingId: string
}
type Login = NonNullable<AuthRequestState['enterpriseLogin']> & Binding
type Services = AuditService | DbService | RedisService | SessionStoreService | AuthzService

export interface EnterpriseLoginEligibility {
  source: (
    tenantId: string,
    id: string,
    ttl: number,
  ) => Effect.Effect<Source | null, unknown, DbService>
  binding: (
    connector: Source['connector'],
    subjectId: string,
    ttl: number,
  ) => Effect.Effect<Binding | null, unknown, DbService>
  verify: (
    source: Source,
    credentials: EnterpriseCredentials,
    subjectId: string,
    account: Binding,
    ttl: number,
  ) => Effect.Effect<Login | null, unknown, Services>
}

const random = () => randomBytes(32).toString('hex')
const digest = (values: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex')
const key = (stage: string, ...values: string[]) =>
  'enterprise:login:' + stage + ':' + digest(values)
const cookie = '__Host-verluma-enterprise'
const cookieOptions = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' } as const
const denied = () => new APIError('UNAUTHORIZED', { message: '企业登录未完成，请重新登录' })
const modeSchema = z.enum(['web', 'client'])
const contextSchema = z.object({
  tenantId: z.uuid(),
  id: z.uuid(),
  mode: modeSchema,
  revision: z.string(),
})
const pendingSchema = contextSchema.extend({ verifier: z.string() })
const identifiedSchema = contextSchema.extend({
  enterpriseManaged: z.boolean(),
  subjectId: z.string(),
  twoFactorEnabled: z.boolean(),
  bindingId: z.uuid(),
  userId: z.uuid(),
  epoch: z.int(),
})
const authCode = z.string().min(1).max(2048)
const exchangeSchema = z.object({ state: z.string().regex(/^[0-9a-f]{64}$/), code: authCode })
type Attempt = z.infer<typeof contextSchema>
// 仅轮换凭证或重新确认映射使登录挑战失效。最终签发仍校验本次反查时的连接器版本。
export const enterpriseLoginRevision = ({ connector, mapping, approvedVersion }: Source) =>
  digest([
    connector.tenantId,
    connector.id,
    connector.platform,
    connector.enterpriseId,
    connector.appId,
    connector.credentials,
    String(approvedVersion),
    mapping,
  ])
const invalid = () => appError('UNAUTHORIZED')

function requestState(request: Request | undefined, origin: string, post = true) {
  const state = authRequestContext.getStore()
  if (
    !request ||
    !state ||
    state.sessionUserId ||
    request.headers.has('authorization') ||
    (post &&
      (request.method !== 'POST' ||
        request.headers.get('origin') !== origin ||
        request.headers.get('sec-fetch-site') === 'cross-site'))
  ) {
    throw denied()
  }
  return state
}

// 插件只使用本次请求中已经装配的服务。裁剪、缺少存储或启动配置变化时拒绝签发。
function run<A, E>(request: Request | undefined, effect: Effect.Effect<A, E, Services>) {
  const context = authRequestContext.getStore()?.context
  if (!context) {
    throw denied()
  }
  const audit = Context.getOption(context, AuditService)
  const db = Context.getOption(context, DbService)
  const redis = Context.getOption(context, RedisService)
  const sessions = Context.getOption(context, SessionStoreService)
  const authz = Context.getOption(context, AuthzService)
  if (
    Option.isNone(audit) ||
    Option.isNone(db) ||
    Option.isNone(redis) ||
    Option.isNone(sessions) ||
    Option.isNone(authz)
  ) {
    throw denied()
  }
  const services = context.pipe(
    Context.add(AuditService, audit.value),
    Context.add(DbService, db.value),
    Context.add(RedisService, redis.value),
    Context.add(SessionStoreService, sessions.value),
    Context.add(AuthzService, authz.value),
  )
  return Effect.runPromiseWith(services)(effect, { signal: request?.signal }).catch(() => {
    throw denied()
  })
}
const read = Effect.fnUntraced(function* <A>(name: string, schema: z.ZodType<A>, consume = true) {
  const redis = yield* RedisService
  const action = consume ? redis.getDel : redis.get
  const raw = yield* action(name)
  if (!raw) {
    return yield* invalid()
  }
  return yield* Effect.try({ try: () => schema.parse(JSON.parse(raw)), catch: invalid })
})

export function makeEnterpriseLogin(
  env: AppEnv,
  eligibility: EnterpriseLoginEligibility,
  exchange = exchangeLoginCode,
): AuthContribution | undefined {
  const file = env.ENTERPRISE_SYNC_CONFIG_FILE
  const ttl = env.ENTERPRISE_GRANT_TTL_SECONDS
  const admin = new URL(env.ADMIN_ORIGIN)
  if (
    !file ||
    !ttl ||
    !env.ENTERPRISE_EXPANSION_THRESHOLD ||
    !hasDepartmentScope ||
    admin.protocol !== 'https:' ||
    new URL(env.BETTER_AUTH_URL).origin !== admin.origin
  ) {
    return
  }
  const origin = admin.origin
  const callbackUri = (platform: Source['connector']['platform']) =>
    origin + '/api/auth/enterprise/callback/' + platform
  const config = loadEnterpriseConfig(file)
  const load = Effect.fnUntraced(function* (
    attempt: Pick<Attempt, 'id' | 'mode'> & Partial<Attempt>,
  ) {
    const settings = yield* config
    const { tenantId } = settings
    if (
      !tenantId ||
      (attempt.tenantId && attempt.tenantId !== tenantId) ||
      !settings.login.some((item) => item.connectorId === attempt.id && item[attempt.mode])
    ) {
      return yield* invalid()
    }
    const source = yield* eligibility.source(tenantId, attempt.id, ttl)
    if (!source || (attempt.revision && enterpriseLoginRevision(source) !== attempt.revision)) {
      return yield* invalid()
    }
    const app = source.connector
    const credentials = yield* Effect.try({
      try: () => openCredentials(app, settings.keyring, app.credentials),
      catch: invalid,
    })
    return { source, app, credentials }
  })

  // 扫码回调只消费本浏览器发起的授权请求，身份信息仅短暂保存在服务器。最终会话由同源 POST 签发。
  const identify = Effect.fnUntraced(function* (
    nonce: string,
    proof: z.infer<typeof exchangeSchema>,
    receivedPath: string | null,
  ) {
    const { verifier, ...attempt } = yield* read(key('pending', nonce, proof.state), pendingSchema)
    const { app, credentials } = yield* load(attempt)
    const redirectUri = callbackUri(app.platform)
    // 只接受授权请求登记的精确回调路径，钉钉客户端授权码只能走同源 POST。
    const expectedPath =
      app.platform === 'dingtalk' && attempt.mode === 'client'
        ? null
        : new URL(redirectUri).pathname
    if (receivedPath !== expectedPath) {
      return yield* invalid()
    }
    const subjectId = yield* Effect.tryPromise({
      try: (signal) =>
        exchange({
          app,
          credentials,
          signal,
          verifier,
          mode: attempt.mode,
          code: proof.code,
          redirectUri,
        }),
      catch: invalid,
    })
    const binding = yield* eligibility.binding(app, subjectId, ttl)
    if (!binding) {
      return yield* invalid()
    }
    return { ...attempt, subjectId, ...binding }
  })
  const verify = Effect.fnUntraced(function* (attempt: z.infer<typeof identifiedSchema>) {
    const { source, credentials } = yield* load(attempt)
    const binding = yield* eligibility.binding(source.connector, attempt.subjectId, ttl)
    if (
      !binding ||
      binding.userId !== attempt.userId ||
      binding.enterpriseManaged !== attempt.enterpriseManaged ||
      binding.bindingId !== attempt.bindingId ||
      binding.epoch !== attempt.epoch ||
      binding.twoFactorEnabled !== attempt.twoFactorEnabled
    ) {
      return yield* invalid()
    }
    const login = yield* eligibility.verify(source, credentials, attempt.subjectId, binding, ttl)
    if (!login) {
      return yield* invalid()
    }
    return login
  })

  const options = createAuthEndpoint('/enterprise/options', { method: 'GET' }, async (ctx) => {
    ctx.setHeader('cache-control', 'no-store')
    requestState(ctx.request, origin, false)
    const entries = await run(
      ctx.request,
      Effect.gen(function* () {
        const { tenantId, login } = yield* config
        if (!tenantId) {
          return []
        }
        const items = []
        for (const { connectorId: id, web, client } of login) {
          if (!web && !client) {
            continue
          }
          const found = yield* eligibility.source(tenantId, id, ttl)
          if (found) {
            items.push({
              id,
              platform: found.connector.platform,
              enterpriseId: found.connector.enterpriseId,
              web,
              client,
            })
          }
        }
        return items
      }),
    )
    return ctx.json(entries)
  })

  const start = createAuthEndpoint(
    '/enterprise/start',
    { method: 'POST', body: z.strictObject({ id: z.uuid(), mode: modeSchema }) },
    async (ctx) => {
      ctx.setHeader('cache-control', 'no-store')
      requestState(ctx.request, origin)
      const { id, mode } = ctx.body
      const state = random()
      const nonce = random()
      const verifier = random()
      const result = await run(
        ctx.request,
        Effect.gen(function* () {
          const { app, source } = yield* load({ id, mode })
          const redis = yield* RedisService
          yield* redis.set(
            key('pending', nonce, state),
            JSON.stringify({
              tenantId: app.tenantId,
              id,
              mode,
              revision: enterpriseLoginRevision(source),
              verifier,
            }),
            300,
          )
          const url = authorizationUrl(
            { app, mode, redirectUri: callbackUri(app.platform), verifier },
            state,
          )
          return url ? { url } : { url: null, state, clientId: app.appId, corpId: app.enterpriseId }
        }),
      )
      await ctx.setSignedCookie(cookie, nonce, ctx.context.secret, {
        ...cookieOptions,
        maxAge: 300,
      })
      return ctx.json(result)
    },
  )

  const callback = createAuthEndpoint(
    '/enterprise/callback/:platform',
    { method: 'GET' },
    async (ctx) => {
      ctx.setHeader('cache-control', 'no-store')
      ctx.setHeader('referrer-policy', 'no-referrer')
      const nonce = await ctx.getSignedCookie(cookie, ctx.context.secret)
      const returnTo = origin + '/sign-in#enterprise-login'
      const fail = () => ctx.redirect(returnTo + '-failed')
      if (!ctx.request || !nonce) {
        throw fail()
      }
      requestState(ctx.request, origin, false)
      const { pathname, searchParams: query } = new URL(ctx.request.url)
      const codes = [...query.getAll('authCode'), ...query.getAll('code')]
      const proof = exchangeSchema.safeParse({ state: query.get('state'), code: codes[0] })
      if (
        !proof.success ||
        query.has('error') ||
        // 已接入协议均未约定响应签发者，不能将未知 iss 作为可忽略参数。
        query.has('iss') ||
        query.getAll('state').length !== 1 ||
        codes.length !== 1
      ) {
        throw fail()
      }
      const ok = await run(
        ctx.request,
        Effect.gen(function* () {
          const identified = yield* identify(nonce, proof.data, pathname)
          const redis = yield* RedisService
          yield* redis.set(key('complete', nonce), JSON.stringify(identified), 60)
          return true
        }),
      ).catch(() => false)
      throw ctx.redirect(ok ? returnTo : returnTo + '-failed')
    },
  )

  const complete = createAuthEndpoint(
    '/enterprise/complete',
    { method: 'POST', body: z.union([exchangeSchema.strict(), z.strictObject({})]) },
    async (ctx) => {
      ctx.setHeader('cache-control', 'no-store')
      const state = requestState(ctx.request, origin)
      const nonce = await ctx.getSignedCookie(cookie, ctx.context.secret)
      if (!nonce) {
        throw denied()
      }
      ctx.setCookie(cookie, '', { ...cookieOptions, maxAge: 0 })
      const attempt = await run(
        ctx.request,
        'code' in ctx.body
          ? identify(nonce, exchangeSchema.parse(ctx.body), null)
          : read(key('complete', nonce), identifiedSchema),
      )
      const login = await run(ctx.request, verify(attempt))
      const { userId, epoch, twoFactorEnabled } = login
      state.loginVersion = { userId, epoch }
      state.enterpriseLogin = login
      const adapter = ctx.context.internalAdapter
      if (twoFactorEnabled) {
        const identifier = '2fa-enterprise-' + random()
        const maxAge = 180
        const expiresAt = await run(
          ctx.request,
          Effect.gen(function* () {
            const redis = yield* RedisService
            yield* redis.set(key('factor', identifier), JSON.stringify(attempt), maxAge)
            return instantToDate((yield* currentInstant).add({ seconds: maxAge }))
          }),
        )
        if (
          !(await adapter.createVerificationValue({ identifier, value: userId, expiresAt })) ||
          !(await adapter.createVerificationValue({
            identifier: '2fa-attempts-' + identifier,
            value: '0',
            expiresAt,
          }))
        ) {
          throw denied()
        }
        const factor = ctx.context.createAuthCookie('two_factor', { maxAge })
        await ctx.setSignedCookie(factor.name, identifier, ctx.context.secret, factor.attributes)
        return ctx.json({
          twoFactorRedirect: true,
          ...(login.enterpriseManaged && { recoveryAvailable: true }),
        })
      }
      const user = await adapter.findUserById(userId)
      if (!user) {
        throw denied()
      }
      const session = await adapter.createSession(userId)
      await setSessionCookie(ctx, { session, user })
      return ctx.json({ ok: true })
    },
  )

  // 恢复入口只接受已通过企业首因子的本次浏览器挑战。成功提交也不签发会话。
  const recovery = createAuthEndpoint(
    '/enterprise/recovery',
    {
      method: 'POST',
      body: z.strictObject({
        code: z
          .string()
          .regex(/^\d{6}$/)
          .optional(),
      }),
    },
    async (ctx) => {
      ctx.setHeader('cache-control', 'no-store')
      requestState(ctx.request, origin)
      const factor = ctx.context.createAuthCookie('two_factor')
      const identifier = await ctx.getSignedCookie(factor.name, ctx.context.secret)
      if (!identifier || !identifier.startsWith('2fa-enterprise-')) {
        throw denied()
      }
      const code = ctx.body.code
      // 与常规二次验证共用一次性挑战，防止登录成功后重放尚未过期的旧 Cookie。
      const adapter = ctx.context.internalAdapter
      const challenge =
        code === undefined
          ? await adapter.findVerificationValue(identifier)
          : await adapter.consumeVerificationValue(identifier)
      if (!challenge) {
        throw denied()
      }
      const response = await run(
        ctx.request,
        Effect.gen(function* () {
          const attempt = yield* read(
            key('factor', identifier),
            identifiedSchema,
            code !== undefined,
          )
          if (
            !attempt.enterpriseManaged ||
            !attempt.twoFactorEnabled ||
            challenge.value !== attempt.userId ||
            challenge.expiresAt.getTime() <= (yield* currentInstant).epochMilliseconds
          ) {
            return yield* invalid()
          }
          const redis = yield* RedisService
          if ((yield* redis.incrWithExpire(key('recovery-limit', attempt.userId), 180)) > 10) {
            return yield* invalid()
          }
          yield* verify(attempt)
          const draftKey = key('recovery', identifier)
          if (code === undefined) {
            return yield* prepareReplacement(env.BETTER_AUTH_SECRET, draftKey, attempt.subjectId)
          }
          return yield* submitReplacement(env.BETTER_AUTH_SECRET, draftKey, code, attempt)
        }),
      )
      return ctx.json(response)
    },
  )

  const beforeFactor = createAuthMiddleware(async (ctx) => {
    const factor = ctx.context.createAuthCookie('two_factor')
    const identifier = await ctx.getSignedCookie(factor.name, ctx.context.secret)
    if (!identifier || !identifier.startsWith('2fa-enterprise-')) {
      return
    }
    ctx.setHeader('cache-control', 'no-store')
    const state = requestState(ctx.request, origin)
    if (ctx.body?.trustDevice === true) {
      throw denied()
    }
    const challenge = await run(
      ctx.request,
      read(key('factor', identifier), identifiedSchema, false),
    )
    const login = await run(ctx.request, verify(challenge))
    if (!login.twoFactorEnabled) {
      throw denied()
    }
    state.enterpriseLogin = login
    state.loginVersion = { userId: login.userId, epoch: login.epoch }
    state.credential = { kind: 'two-factor' }
  })
  return {
    schema: {},
    disabledPaths: [],
    discoveryPaths: [],
    protocolPaths: [],
    route: (path) => (path.startsWith('/enterprise/') ? 'login' : undefined),
    adapt: (base) => base,
    plugins: [
      {
        id: 'verluma-enterprise-login',
        endpoints: {
          enterpriseLoginOptions: options,
          enterpriseLoginStart: start,
          enterpriseLoginCallback: callback,
          enterpriseLoginComplete: complete,
          enterpriseRecovery: recovery,
        },
        hooks: {
          before: [
            {
              matcher: (ctx) =>
                ctx.path === '/two-factor/verify-totp' ||
                ctx.path === '/two-factor/verify-backup-code',
              handler: beforeFactor,
            },
          ],
        },
      },
    ],
  }
}
