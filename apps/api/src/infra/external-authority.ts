import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { Clock, Context, Effect, Layer, Option } from 'effect'
import { z } from 'zod'

import { appError } from '#shared/errors'
import { UuidSchema } from '@verluma/contract'
import {
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthResources,
  sessions,
} from '@verluma/db/schema'

import { AuthService } from './auth.layer.ts'
import { DbService } from './db.layer.ts'
import type { AppEnv } from './env.ts'
import { parseExternalConfig, scopes, type ExternalConfig } from './external-config.ts'
import { SessionStoreService } from './session-store.ts'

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

const identity = z.strictObject({
  issuer: z.string(),
  resource: z.string(),
  clientId: z.string(),
  subject: UuidSchema,
  session: z.guid(),
  consent: z.guid(),
  scopes: z.array(z.enum(scopes)),
})
export const delegationSchema = identity.extend({ clientUuid: z.guid() })
export type Delegation = z.infer<typeof delegationSchema>

const access = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  client_id: z.string(),
  sub: UuidSchema,
  sid: z.guid(),
  consent_id: z.guid(),
  scope: z.string(),
  exp: z.int(),
  iat: z.int(),
})

// 只接受当前认证实例校验过签名、签发方和资源的访问令牌。这里不读取 Cookie 或员工 Bearer。
export const inspectToken = Effect.fn('external.inspect')(function* (
  config: ExternalConfig,
  token: string,
) {
  const auth = Option.getOrUndefined(yield* Effect.serviceOption(AuthService))
  const verify = auth?.verifyMcpToken
  if (!verify) {
    return yield* appError('UNAUTHORIZED')
  }
  const claims = access.safeParse(
    yield* Effect.tryPromise({
      try: () => verify(token),
      catch: () => appError('UNAUTHORIZED'),
    }),
  )
  if (!claims.success) {
    return yield* appError('UNAUTHORIZED')
  }
  const { iss, aud, sub, sid, client_id, consent_id, iat, exp, scope } = claims.data
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  if (
    iss !== config.issuer ||
    ![aud].flat().includes(config.resource) ||
    iat > now ||
    exp <= now ||
    !config.clients.some((c) => c.clientId === client_id)
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  const granted = new Set(scope.split(' '))
  return {
    issuer: iss,
    resource: config.resource,
    subject: sub,
    clientId: client_id,
    session: sid,
    consent: consent_id,
    expires: exp,
    scopes: scopes.filter((scope) => granted.has(scope)),
  }
})

// JWT 过期阻止新请求。已签发交接和待确认提案只保留委托标识，始终按原会话和原同意记录复核。
export const recheckDelegation = Effect.fn('external.recheck')(function* (
  config: ExternalConfig,
  source: z.infer<typeof identity> | Delegation,
  lock = false,
) {
  const client = config.clients.find((c) => c.clientId === source.clientId)
  if (!client || source.issuer !== config.issuer || source.resource !== config.resource) {
    return yield* appError('UNAUTHORIZED')
  }
  const db = yield* DbService
  const sessionStore = yield* SessionStoreService
  const [row] = yield* db.use((d) => {
    const query = d
      .select({
        clientUuid: oauthClients.id,
        allowed: oauthClients.scopes,
        resourceScopes: oauthResources.allowedScopes,
        granted: oauthConsents.scopes,
        resources: oauthConsents.resources,
      })
      .from(oauthConsents)
      .innerJoin(oauthClients, eq(oauthClients.clientId, oauthConsents.clientId))
      .innerJoin(oauthClientResources, eq(oauthClientResources.clientId, oauthClients.clientId))
      .innerJoin(oauthResources, eq(oauthResources.identifier, oauthClientResources.resourceId))
      .innerJoin(sessions, eq(sessions.userId, oauthConsents.userId))
      .where(
        and(
          eq(oauthConsents.id, source.consent),
          eq(oauthConsents.userId, source.subject),
          eq(oauthClients.clientId, source.clientId),
          eq(oauthClients.disabled, false),
          eq(oauthClients.requirePKCE, true),
          eq(oauthClients.tokenEndpointAuthMethod, 'none'),
          isNull(oauthClients.clientSecret),
          eq(oauthClients.skipConsent, false),
          eq(oauthResources.identifier, config.resource),
          eq(oauthResources.disabled, false),
          eq(sessions.id, source.session),
          gt(sessionStore.limits.deadline, sql`clock_timestamp()`),
        ),
      )
    return lock ? query.for('share') : query
  })
  if (
    !row?.resources?.includes(config.resource) ||
    (lock &&
      !(yield* sessionStore.hasActiveSession(source.session, source.subject, {
        lock: true,
      }))) ||
    ('clientUuid' in source && row.clientUuid !== source.clientUuid)
  ) {
    return yield* appError('UNAUTHORIZED')
  }
  const clientScopes = client.scopes.filter(
    (scope) =>
      row.allowed?.includes(scope) &&
      (row.resourceScopes === null || row.resourceScopes.includes(scope)),
  )
  return {
    clientScopes,
    issuer: source.issuer,
    resource: source.resource,
    clientId: source.clientId,
    clientUuid: row.clientUuid,
    subject: source.subject,
    session: source.session,
    consent: source.consent,
    scopes: source.scopes.filter(
      (scope) => clientScopes.includes(scope) && row.granted.includes(scope),
    ),
  } satisfies Delegation & { clientScopes: Delegation['scopes'] }
})
