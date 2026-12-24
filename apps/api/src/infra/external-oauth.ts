import { mcp, requireMcpAuth } from '@better-auth/mcp'
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import type { DBAdapter } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { jwt } from 'better-auth/plugins/jwt'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import {
  jwks,
  oauthClients,
  oauthConsents,
  oauthAccessTokens,
  oauthRefreshTokens,
  oauthResources,
  oauthClientResources,
} from '@verluma/db/schema'

import { authRequestContext, type AuthRequestState } from './auth-hooks.ts'
import type { AuthContribution } from './auth.layer.ts'
import { parseExternalConfig, type ExternalConfig } from './external-config.ts'

const metadata = '/.well-known/oauth-protected-resource'
const serverMetadata = '/.well-known/oauth-authorization-server'
const discoveryPaths = [
  metadata,
  metadata + '/api/admin/mcp',
  serverMetadata + '/api/auth',
  '/api/auth' + serverMetadata,
  '/api/auth/jwks',
]
const protocol = new Set(['/oauth2/token', '/oauth2/introspect', '/oauth2/revoke'])
const browser = new Set(['/oauth2/delete-consent', '/oauth2/get-consents'])
const signedRequest = new Set([
  '/oauth2/consent',
  '/oauth2/public-client-prelogin',
  '/sign-in/username',
  '/passkey/verify-authentication',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
])

const route: AuthContribution['route'] = (path) => {
  if (
    path === '/jwks' ||
    path === serverMetadata ||
    path === '/oauth2/public-client-prelogin' ||
    discoveryPaths.includes(path)
  ) {
    return 'public'
  }
  if (protocol.has(path)) {
    return 'protocol'
  }
  if (path === '/oauth2/authorize') {
    return 'authorize'
  }
  if (path === '/oauth2/consent') {
    return 'consent'
  }
  if (browser.has(path)) {
    return 'browser'
  }
  if (path.startsWith('/oauth2/') || path.startsWith('/admin/oauth2/')) {
    return 'blocked'
  }
}

// 只有数值回环地址可变更端口，路径和查询仍按登记时的原始字符串匹配。
const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\])(?::\d+)?(?=[/?]|$)/
function matchesRedirect(redirect: string, registered: readonly string[]) {
  return registered.some(
    (uri) =>
      uri === redirect ||
      (loopback.test(uri) &&
        loopback.test(redirect) &&
        uri.replace(loopback, '$1') === redirect.replace(loopback, '$1')),
  )
}
const authorization = z.object({
  response_type: z.literal('code'),
  client_id: z.string(),
  redirect_uri: z.url(),
  resource: z.string(),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  scope: z.string().min(1),
})
const consentSchema = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  clientId: z.string(),
  scopes: z.array(z.string()),
  resources: z.array(z.string()).nullish(),
})
const codeSchema = z.object({
  type: z.literal('authorization_code'),
  userId: z.uuid(),
  sessionId: z.uuid(),
  query: authorization,
  resource: z.array(z.string()),
})

const invalidGrant = () =>
  new APIError('BAD_REQUEST', { error: 'invalid_grant', message: '授权已失效，请重新授权' })

function validateAuthorization(input: unknown, config: ExternalConfig) {
  const parsed = authorization.safeParse(input)
  if (!parsed.success) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_request', message: '授权参数无效' })
  }
  const query = parsed.data
  const client = config.clients.find((c) => c.clientId === query.client_id)
  if (!client || !matchesRedirect(query.redirect_uri, client.redirectUris)) {
    throw new APIError('BAD_REQUEST', {
      error: 'invalid_client',
      message: '客户端或回调地址未登记',
    })
  }
  if (query.resource !== config.resource) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_target', message: '授权资源地址不匹配' })
  }
  const scopes = query.scope.split(' ')
  const allowed = new Set<string>(client.scopes)
  if (scopes.some((s) => !allowed.has(s)) || new Set(scopes).size !== scopes.length) {
    throw new APIError('BAD_REQUEST', { error: 'invalid_scope', message: '未登记该授权范围' })
  }
  return { clientId: query.client_id, scopes }
}

type Consent = z.infer<typeof consentSchema>
interface GrantRequest {
  readonly clientId: string
  readonly scopes: string[]
  consent?: Consent
}
const grants = new WeakMap<AuthRequestState, GrantRequest>()
function currentGrant() {
  const request = authRequestContext.getStore()
  return request && grants.get(request)
}

// OAuth Provider 原生只按 clientId + userId 查当前同意。发码时把实际读到的同意 ID
// 写进授权码自己的 referenceId，兑换时不能按当前范围重新推断旧授权。
const adapt: AuthContribution['adapt'] = (base, db) => ({
  ...base,
  async findOne<T>(input: Parameters<DBAdapter['findOne']>[0]) {
    const found = await base.findOne<T>(input)
    const grant = currentGrant()
    if (found && input.model === 'oauthConsent' && grant) {
      const consent = consentSchema.parse(found)
      if (consent.clientId !== grant.clientId) {
        throw invalidGrant()
      }
      // SDK 对原范围的子集默认跳过同意。缩权同样需在界面确认。
      if (consent.scopes.some((scope) => !grant.scopes.includes(scope))) {
        return null
      }
      grant.consent = consent
    }
    return found
  },
  async create<T extends Record<string, unknown>, R = T>(
    input: Parameters<typeof base.create<T, R>>[0],
  ) {
    const grant = currentGrant()
    if (!grant || input.model !== 'verification') {
      return base.create<T, R>(input)
    }
    const consent = grant.consent
    const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(String(input.data.value)))
    const code = codeSchema.parse(raw)
    if (
      !consent ||
      code.userId !== consent.userId ||
      code.query.client_id !== consent.clientId ||
      code.resource.length !== 1 ||
      code.resource[0] !== code.query.resource ||
      !consent.resources?.includes(code.query.resource) ||
      !code.query.scope.split(' ').every((scope) => consent.scopes.includes(scope))
    ) {
      throw invalidGrant()
    }
    return base.create<T, R>({
      ...input,
      data: { ...input.data, value: JSON.stringify({ ...raw, referenceId: consent.id }) },
    })
  },
  async update<T>(input: Parameters<DBAdapter['update']>[0]) {
    if (input.model !== 'oauthConsent') {
      return base.update<T>(input)
    }
    const [where] = input.where
    const update = z
      .object({
        scopes: z.array(z.string()),
        resources: z.array(z.string()),
        requestedUserInfoClaims: z.array(z.string()),
        updatedAt: z.date(),
      })
      .parse(input.update)
    const userId = authRequestContext.getStore()?.sessionUserId
    if (
      !userId ||
      input.where.length !== 1 ||
      where?.field !== 'id' ||
      typeof where.value !== 'string'
    ) {
      throw invalidGrant()
    }
    // 授权移除任何一项时同步更换身份；只扩权则保留旧令牌本身的最小范围。
    const [row] = await db
      .update(oauthConsents)
      .set({
        ...update,
        id: sql`case when ${oauthConsents.scopes} <@ ${sql.param(update.scopes, oauthConsents.scopes)}
          and ${oauthConsents.resources} <@ ${sql.param(update.resources, oauthConsents.resources)}
          then ${oauthConsents.id} else uuidv7() end`,
      })
      .where(and(eq(oauthConsents.id, where.value), eq(oauthConsents.userId, userId)))
      .returning()
    if (!row) {
      throw invalidGrant()
    }
    return row as T
  },
})

export function makeExternalOAuth(
  ...args: Parameters<typeof parseExternalConfig>
): AuthContribution | undefined {
  const config = parseExternalConfig(...args)
  if (!config) {
    return undefined
  }
  const { admin, issuer, resource } = config
  const provider = mcp({
    loginPage: admin + '/sign-in',
    consentPage: admin + '/oauth/consent',
    resource,
    scopes: [...new Set(config.clients.flatMap((client) => client.scopes))],
    enforcePerClientResources: true,
    allowDynamicClientRegistration: false,
    allowUnauthenticatedClientRegistration: false,
    allowPublicClientPrelogin: true,
    // 让 Provider 在同意页的签名查询中附带原始会话 ba_pl，不新增登录步骤。
    postLogin: {
      page: admin + '/oauth/consent',
      shouldRedirect: () => false,
      consentReferenceId: () => undefined,
    },
    grantTypes: ['authorization_code'],
    // claims.accessToken 还提供当前适配器、客户端和会话。兑换时按原同意 ID 复核，
    // 即使撤销后在同一秒重新同意，也不能用未兑现的旧授权码签发新令牌。
    extensions: [
      {
        claims: {
          async accessToken({ ctx, referenceId, user, client, sessionId, scopes, resources }) {
            if (
              !referenceId ||
              !user ||
              !sessionId ||
              resources?.length !== 1 ||
              resources[0] !== resource
            ) {
              throw invalidGrant()
            }
            const consent = await ctx.context.adapter.findOne<Consent>({
              model: 'oauthConsent',
              where: [
                { field: 'id', value: referenceId },
                { field: 'clientId', value: client.clientId },
                { field: 'userId', value: user.id },
              ],
            })
            if (
              !consent?.resources?.includes(resource) ||
              !scopes.every((scope) => consent.scopes.includes(scope))
            ) {
              throw invalidGrant()
            }
            return { consent_id: referenceId }
          },
        },
      },
    ],
  })
  const { oauthClientAssertion: _assertions, ...schema } = provider.schema
  return {
    discoveryPaths,
    protocolPaths: Array.from(protocol, (path) => '/api/auth' + path),
    route,
    disabledPaths: ['/token'],
    plugins: [
      jwt({ disableSettingJwtHeader: true, jwt: { issuer } }),
      {
        id: 'verluma-authorization',
        hooks: {
          before: [
            {
              matcher: (ctx) =>
                ctx.path === '/oauth2/authorize' ||
                ctx.path === '/oauth2/token' ||
                !!ctx.body?.oauth_query,
              handler: createAuthMiddleware(async (ctx) => {
                if (ctx.path === '/oauth2/token') {
                  const client = config.clients.find((c) => c.clientId === ctx.body?.client_id)
                  if (
                    !client ||
                    ctx.body?.grant_type !== 'authorization_code' ||
                    !ctx.body?.code_verifier ||
                    typeof ctx.body.redirect_uri !== 'string' ||
                    !matchesRedirect(ctx.body.redirect_uri, client.redirectUris) ||
                    ctx.body.resource !== resource ||
                    ctx.body.client_assertion ||
                    ctx.body.client_secret
                  ) {
                    throw invalidGrant()
                  }
                  return
                }
                if (ctx.headers?.has('authorization')) {
                  throw new APIError('UNAUTHORIZED', { message: '请使用管理台浏览器会话' })
                }
                if (ctx.path === '/oauth2/authorize') {
                  const directPost =
                    ctx.method === 'POST' &&
                    ctx.request &&
                    new URL(ctx.request.url).pathname === '/api/auth/oauth2/authorize'
                  const query = directPost ? ctx.body : ctx.query
                  const state = authRequestContext.getStore()
                  if (!state) {
                    throw invalidGrant()
                  }
                  grants.set(state, validateAuthorization(query, config))
                } else {
                  const signed = ctx.body?.oauth_query
                  if (
                    !signedRequest.has(ctx.path) ||
                    typeof signed !== 'string' ||
                    !(await verifyOAuthQueryParams(signed, ctx.context.secret))
                  ) {
                    throw invalidGrant()
                  }
                  const query = new URLSearchParams(signed)
                  if (
                    ctx.path === '/oauth2/consent' &&
                    query.get('ba_pl') !== authRequestContext.getStore()?.sessionId
                  ) {
                    throw invalidGrant()
                  }
                  const input = Object.fromEntries(query)
                  if (ctx.body?.scope !== undefined) {
                    input.scope = ctx.body.scope
                  }
                  validateAuthorization(input, config)
                }
              }),
            },
          ],
        },
      },
      { ...provider, schema },
    ],
    schema: {
      jwks,
      oauthClient: oauthClients,
      oauthConsent: oauthConsents,
      oauthAccessToken: oauthAccessTokens,
      oauthRefreshToken: oauthRefreshTokens,
      oauthResource: oauthResources,
      oauthClientResource: oauthClientResources,
    },
    adapt,
    verifier(auth) {
      const verify = requireMcpAuth(auth, (_request, claims) => Response.json(claims), {
        issuer,
        resource,
      })
      return async (token) => {
        const response = await verify(
          new Request(resource, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token },
          }),
        )
        return response.ok ? response.json() : null
      }
    },
  }
}
