import { createHash, createHmac, randomBytes } from 'node:crypto'

import { Clock, Effect, Layer, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { DelegationCheck } from '#features/proposals/ports'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { EnvService } from '#infra/env'
import {
  ExternalAuthority,
  delegationSchema,
  recheckDelegation,
  type Delegation,
} from '#infra/external-authority'
import type { ExternalConfig } from '#infra/external-config'
import { RedisService } from '#infra/redis.layer'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { authorityDigest } from '#shared/proposal-digest'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  UuidSchema,
  type AllAuditEvents,
  type Permission,
  type ProposedChange,
} from '@verluma/contract'

export type ExternalResource = Extract<
  AllAuditEvents,
  { action: 'external:access' }
>['resourceType']
export const denied = () => appError('FORBIDDEN', { action: 'external:access' })

export const resolveAccess = Effect.fn('external.access')(function* (
  { clientScopes, ...grant }: Delegation & { clientScopes: Delegation['scopes'] },
  callId: string,
  candidates: readonly Permission[],
) {
  const actor = yield* loadPrincipalFromDb(grant.subject, true)
  const env = Option.getOrUndefined(yield* Effect.serviceOption(EnvService))
  if (
    !actor ||
    actor.isDisabled ||
    actor.mustChangePassword ||
    (!actor.twoFactorEnabled && requiresTwoFactor(actor, env))
  ) {
    return yield* denied()
  }
  const authz = yield* AuthzService
  const allowed = new Set(
    yield* authz.evaluateAllowedActions(toAuthzPrincipalSlice(actor), GLOBAL_RESOURCE, candidates),
  )
  return { actor, grant, clientScopes, callId, allowed }
})
export type ExternalAccess = Effect.Success<ReturnType<typeof resolveAccess>>

export const recordAccess = Effect.fn('external.audit')(function* (
  access: ExternalAccess,
  resource: ExternalResource,
  operation: string,
  outcome: string,
) {
  const audit = yield* AuditService
  const { grant, callId, actor } = access
  const delegationId = createHash('sha256')
    .update(
      JSON.stringify([grant.issuer, grant.clientUuid, grant.subject, grant.session, grant.consent]),
    )
    .digest('hex')
  const entry = {
    action: 'external:access' as const,
    afterSnapshot: {
      source: 'external',
      operation,
      outcome,
      callId,
      clientId: grant.clientId,
      delegationId,
      subject: actor.id,
    },
  }
  return yield* match(resource)
    .with('dict_type', (r) => audit.record(r, entry))
    .with('dict_item', (r) => audit.record(r, entry))
    .with('role', (r) => audit.record(r, entry))
    .with('notice', (r) => audit.record(r, entry))
    .with('business_skill', (r) => audit.record(r, entry))
    .with('external', (r) => audit.record(r, entry))
    .exhaustive()
})

export const checkQuota = Effect.fn('external.quota')(function* (
  subject: string,
  clientId: string,
  kind: 'request' | 'draft',
) {
  const redis = yield* RedisService
  const minute = Math.floor((yield* Clock.currentTimeMillis) / 60000)
  for (const [axis, id, limit] of [
    ['user', subject, kind === 'draft' ? 5 : 60],
    ['client', clientId, kind === 'draft' ? 50 : 600],
  ] as const) {
    const count = yield* redis.incrWithExpire(
      'external:' + JSON.stringify([kind, axis, id, minute]),
      120,
    )
    if (count < 1 || count > limit) {
      return yield* appError('RATE_LIMITED', { retryAfterSeconds: 60 })
    }
  }
})

export const delegationCheckLayer = Layer.succeed(
  DelegationCheck,
  Effect.fnUntraced(function* (
    value: unknown,
    actorId: string,
    client: string,
    kind: ProposedChange['kind'],
  ) {
    const config = Option.getOrUndefined(yield* Effect.serviceOption(ExternalAuthority))
    const grant = delegationSchema.safeParse(value)
    if (
      !config ||
      !grant.success ||
      grant.data.subject !== actorId ||
      grant.data.clientId !== client
    ) {
      return yield* appError('UNAUTHORIZED')
    }
    const checked = yield* recheckDelegation(config, grant.data, true)
    const required =
      kind === 'item'
        ? (['dict:read', 'dict:propose'] as const)
        : kind === 'notice'
          ? (['notice:read', 'notice:propose'] as const)
          : undefined
    if (!required || !required.every((scope) => checked.scopes.includes(scope))) {
      return yield* appError('UNAUTHORIZED')
    }
    return { ...grant.data, scopes: [...required] }
  }),
)

const envelope = z.strictObject({
  version: z.literal(2),
  page: z.string(),
  expires: z.int(),
  callId: UuidSchema,
  authorityHash: z.string().length(64),
  grant: delegationSchema,
  target: z.unknown(),
})
const lifetime = 300

// 引用不以明文进入缓存键。即使缓存内容被替换也不能改写目标、委托或有效期。
function ticketKey(ref: string) {
  return 'external:handoff:' + createHash('sha256').update(ref).digest('hex')
}
function sign(secret: string, ref: string, payload: string) {
  return createHmac('sha256', secret)
    .update('external:handoff:' + ref + '.')
    .update(payload)
    .digest('base64url')
}
function decode(secret: string, ref: string, value: string | null) {
  if (!value || value[43] !== '.' || sign(secret, ref, value.slice(44)) !== value.slice(0, 43)) {
    return
  }
  try {
    return envelope.safeParse(JSON.parse(value.slice(44))).data
  } catch {
    // 损坏的交接与不存在的引用对访问者同样不可见。
    return undefined
  }
}

export const saveHandoff = Effect.fn('external.saveHandoff')(function* (
  config: ExternalConfig,
  { actor, grant, callId }: ExternalAccess,
  page: string,
  target: unknown,
) {
  const ref = randomBytes(32).toString('base64url')
  const expires = (yield* Clock.currentTimeMillis) + lifetime * 1000
  const payload = JSON.stringify(
    envelope.parse({
      version: 2,
      page,
      grant,
      callId,
      authorityHash: authorityDigest(actor),
      target,
      expires,
    }),
  )
  const redis = yield* RedisService
  yield* redis.set(ticketKey(ref), sign(config.secret, ref, payload) + '.' + payload, lifetime)
  return config.admin + page + '#handoff=' + ref
})

export const readHandoff = Effect.fn('external.readHandoff')(function* (
  ref: string,
  page: string,
  required: readonly Permission[],
) {
  const authority = yield* ExternalAuthority
  const actor = yield* CurrentActor
  const context = yield* CurrentRequestContext
  const missing = appError('NOT_FOUND', { resource: '交接链接' })
  if (!authority || context?.authMode !== 'cookie' || !context.sessionId) {
    return yield* missing
  }
  const redis = yield* RedisService
  const ticket = decode(authority.secret, ref, yield* redis.get(ticketKey(ref)))
  if (
    !ticket ||
    ticket.page !== page ||
    ticket.grant.subject !== actor.id ||
    ticket.authorityHash !== authorityDigest(actor) ||
    ticket.expires <= (yield* Clock.currentTimeMillis)
  ) {
    return yield* missing
  }
  yield* checkQuota(actor.id, ticket.grant.clientId, 'request')
  const grant = yield* recheckDelegation(authority, ticket.grant).pipe(
    Effect.mapError(() => missing),
  )
  const access = yield* resolveAccess(grant, ticket.callId, required)
  if (authorityDigest(access.actor) !== ticket.authorityHash) {
    return yield* missing
  }
  return { access, target: ticket.target, expires: ticket.expires, missing }
})
