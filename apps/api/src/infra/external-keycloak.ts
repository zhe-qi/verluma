import process from 'node:process'

import { Clock, Context, Effect, Layer } from 'effect'
import { z } from 'zod'

import { appError } from '#shared/errors'
import { UuidSchema } from '@verluma/contract'

import type { AppEnv } from './env.ts'

export const scopes = ['dict:read', 'dict:draft', 'skills:read', 'dict:propose'] as const
const client = z.string().regex(/^[\w.-]{1,100}$/)
const configSchema = z.object({
  EXTERNAL_ISSUER: z.url(),
  EXTERNAL_HOST_CLIENT: client,
  EXTERNAL_RESOURCE_CLIENT: client,
  EXTERNAL_RESOURCE_SECRET: z.string().min(24),
})

export function parseExternalConfig(
  env: Pick<AppEnv, 'NODE_ENV' | 'APP_PUBLIC_URL' | 'ADMIN_ORIGIN'>,
  source: NodeJS.ProcessEnv = process.env,
) {
  if (source['EXTERNAL_ENABLED'] === undefined || source['EXTERNAL_ENABLED'] === 'false') {
    return null
  }
  const result = configSchema.safeParse(source)
  if (source['EXTERNAL_ENABLED'] !== 'true' || !result.success) {
    throw new Error('外部助手的授权配置无效')
  }
  const {
    EXTERNAL_ISSUER: issuer,
    EXTERNAL_HOST_CLIENT: host,
    EXTERNAL_RESOURCE_CLIENT: resourceClient,
    EXTERNAL_RESOURCE_SECRET: secret,
  } = result.data
  const realm = issuer.match(/\/realms\/([\w-]+)$/)?.[1]
  if (!realm || host === resourceClient) {
    throw new Error('外部助手的授权域或客户端无效')
  }
  for (const value of [issuer, env.APP_PUBLIC_URL, env.ADMIN_ORIGIN]) {
    const url = new URL(value)
    const local =
      env.NODE_ENV !== 'production' &&
      url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (
      (url.protocol !== 'https:' && !local) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('外部助手需要可信 HTTPS 地址')
    }
  }
  const resource = new URL('/api/admin/mcp', env.APP_PUBLIC_URL).href
  return {
    issuer,
    host,
    resourceClient,
    secret,
    resource,
    admin: new URL(env.ADMIN_ORIGIN).origin,
    management: issuer.slice(0, issuer.lastIndexOf('/realms/')) + '/admin/realms/' + realm,
  }
}
export type ExternalConfig = NonNullable<ReturnType<typeof parseExternalConfig>>
export class ExternalAuthority extends Context.Service<ExternalAuthority, ExternalConfig | null>()(
  '@verluma/api/ExternalAuthority',
) {
  static layer(env: AppEnv) {
    return Layer.effect(
      ExternalAuthority,
      Effect.try({
        try: () => parseExternalConfig(env),
        catch: () => new Error('外部助手配置无效'),
      }),
    )
  }
}

const access = z.object({
  active: z.literal(true),
  typ: z.literal('Bearer'),
  iss: z.string(),
  client_id: client,
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.int(),
  iat: z.int(),
  nbf: z.int().optional(),
  sub: UuidSchema,
  sid: z.guid(),
  scope: z.string(),
})
export const delegationSchema = z.strictObject({
  issuer: z.string(),
  resource: z.string(),
  clientId: client,
  subject: UuidSchema,
  session: z.guid(),
  clientUuid: z.guid(),
  consent: z.int(),
  scopes: z.array(z.enum(scopes)),
})
export type Delegation = z.infer<typeof delegationSchema>

const request = Effect.fnUntraced(function* (url: string, init: RequestInit) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      })
      if (!response.ok) {
        throw new Error('授权服务不可用')
      }
      const data: unknown = await response.json()
      return data
    },
    catch: () => appError('INTERNAL_SERVER_ERROR', undefined, { why: '无法确认外部授权状态' }),
  })
})
function exchange(config: ExternalConfig, path: string, fields: Record<string, string>) {
  return request(config.issuer + '/protocol/openid-connect/' + path, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: config.resourceClient,
      client_secret: config.secret,
      ...fields,
    }),
  })
}

export const inspectToken = Effect.fn('external.inspect')(function* (
  config: ExternalConfig,
  token: string,
) {
  const result = access.safeParse(
    yield* exchange(config, 'token/introspect', { token, token_type_hint: 'access_token' }),
  )
  if (!result.success) {
    return yield* appError('UNAUTHORIZED')
  }
  const claims = result.data
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  if (
    claims.iss !== config.issuer ||
    claims.client_id !== config.host ||
    ![claims.aud].flat().includes(config.resource) ||
    claims.exp <= now ||
    claims.iat > now ||
    (claims.nbf !== undefined && claims.nbf > now)
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  const granted = new Set(claims.scope.split(' '))
  return {
    issuer: claims.iss,
    clientId: claims.client_id,
    subject: claims.sub,
    resource: config.resource,
    session: claims.sid,
    scopes: scopes.filter((s) => granted.has(s)),
    expires: claims.exp,
  }
})

const clients = z.array(
  z.object({
    id: z.guid(),
    clientId: z.string(),
    enabled: z.boolean(),
    consentRequired: z.boolean(),
    standardFlowEnabled: z.boolean(),
    serviceAccountsEnabled: z.boolean(),
    directAccessGrantsEnabled: z.boolean(),
  }),
)
const sessions = z.array(
  z.object({ id: z.string(), userId: z.string(), clients: z.record(z.string(), z.string()) }),
)
const consents = z.array(
  z.object({
    clientId: z.string(),
    createdDate: z.int(),
    grantedClientScopes: z.array(z.string()),
  }),
)

/** 后台凭据仅查授权状态。业务主体始终来自原用户，交接复核无需保存访问令牌。 */
export const recheckDelegation = Effect.fn('external.recheck')(function* (
  config: ExternalConfig,
  source: Delegation | Effect.Success<ReturnType<typeof inspectToken>>,
) {
  const { issuer, resource, clientId, subject, session, scopes: requested } = source
  if (issuer !== config.issuer || resource !== config.resource || clientId !== config.host) {
    return yield* appError('UNAUTHORIZED')
  }
  const auth = z
    .object({ access_token: z.string().min(1) })
    .safeParse(yield* exchange(config, 'token', { grant_type: 'client_credentials' }))
  if (!auth.success) {
    return yield* appError('INTERNAL_SERVER_ERROR')
  }
  const get = (path: string) =>
    request(config.management + path, {
      headers: { authorization: 'Bearer ' + auth.data.access_token },
    })
  const [host, user, active, grants] = yield* Effect.all(
    [
      get('/clients?clientId=' + encodeURIComponent(clientId)),
      get('/users/' + subject),
      get('/users/' + subject + '/sessions'),
      get('/users/' + subject + '/consents'),
    ],
    { concurrency: 4 },
  )
  const registered = clients
    .safeParse(host)
    .data?.find(
      (c) =>
        c.clientId === clientId &&
        c.enabled &&
        c.consentRequired &&
        c.standardFlowEnabled &&
        !c.serviceAccountsEnabled &&
        !c.directAccessGrantsEnabled,
    )
  const consent = consents.safeParse(grants).data?.find((c) => c.clientId === clientId)
  if (
    !registered ||
    !consent ||
    !z.object({ enabled: z.literal(true), id: z.literal(subject) }).safeParse(user).success ||
    !sessions
      .safeParse(active)
      .data?.some(
        (s) => s.id === session && s.userId === subject && s.clients[registered.id] === clientId,
      ) ||
    ('clientUuid' in source &&
      (source.clientUuid !== registered.id || source.consent !== consent.createdDate))
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  return {
    issuer,
    resource,
    clientId,
    subject,
    session,
    clientUuid: registered.id,
    consent: consent.createdDate,
    scopes: requested.filter((s) => consent.grantedClientScopes.includes(s)),
  }
})
