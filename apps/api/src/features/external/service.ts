import { createHash, createHmac, randomBytes } from 'node:crypto'

import { Clock, Effect, Option, Layer } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { exactDictQuery } from '#features/dicts/queries'
import { getDictTypeById } from '#features/dicts/service'
import { DelegationCheck } from '#features/proposals/ports'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { EnvService } from '#infra/env'
import {
  delegationSchema,
  ExternalAuthority,
  recheckDelegation,
  type Delegation,
  type ExternalConfig,
} from '#infra/external-keycloak'
import { RedisService } from '#infra/redis.layer'
import { toAuthzPrincipalSlice } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  DictCodeInputSchema,
  DictDraftSchema,
  UuidSchema,
  type DictHandoffSchema,
} from '@verluma/contract'

const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page') }),
  z.strictObject({
    kind: z.literal('detail'),
    id: UuidSchema,
    code: DictCodeInputSchema.shape.code,
  }),
  z.strictObject({ kind: z.literal('draft'), draft: DictDraftSchema }),
])
const ticketSchema = z.strictObject({
  version: z.literal(1),
  page: z.literal('/system/dicts'),
  expires: z.int(),
  callId: UuidSchema,
  departmentId: UuidSchema.nullable(),
  grant: delegationSchema,
  target: targetSchema,
})
const lifetime = 300
export const denied = () => appError('FORBIDDEN', { action: 'dict:read' })

export const resolveAccess = Effect.fn('external.access')(function* (
  grant: Delegation,
  callId: string,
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
    yield* authz.evaluateAllowedActions(toAuthzPrincipalSlice(actor), GLOBAL_RESOURCE, [
      exactDictQuery.required,
      'dict:write',
    ]),
  )
  if (!allowed.has(exactDictQuery.required) || !grant.scopes.includes('dict:read')) {
    return yield* denied()
  }
  return {
    actor,
    grant,
    callId,
    readPermissions: new Set(
      grant.scopes.filter((scope) => scope === exactDictQuery.required && allowed.has(scope)),
    ),
    canPropose: allowed.has('dict:write') && grant.scopes.includes('dict:propose'),
    canDraft: allowed.has('dict:write') && grant.scopes.includes('dict:draft'),
  }
})
export type ExternalAccess = Effect.Success<ReturnType<typeof resolveAccess>>

export const recordAccess = Effect.fn('external.audit')(function* (
  access: ExternalAccess,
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
  return yield* audit.record('dict_type', {
    action: 'external:access',
    afterSnapshot: {
      source: 'external',
      operation,
      outcome,
      callId,
      clientId: grant.clientId,
      delegationId,
      subject: actor.id,
    },
  })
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
export const makeLink = Effect.fn('external.link')(function* (
  config: ExternalConfig,
  access: ExternalAccess,
  target: z.infer<typeof targetSchema>,
) {
  const { actor, grant, callId } = access
  if (target.kind === 'draft') {
    if (!access.canDraft) {
      return yield* denied()
    }
    yield* checkQuota(actor.id, grant.clientId, 'draft')
  }
  const ref = randomBytes(32).toString('base64url')
  const expires = (yield* Clock.currentTimeMillis) + lifetime * 1000
  const payload = JSON.stringify(
    ticketSchema.parse({
      version: 1,
      page: '/system/dicts',
      grant,
      callId,
      departmentId: actor.departmentId,
      target,
      expires,
    }),
  )
  const redis = yield* RedisService
  yield* redis.set(ticketKey(ref), sign(config.secret, ref, payload) + '.' + payload, lifetime)
  return config.admin + '/system/dicts#handoff=' + ref
})
function decode(secret: string, ref: string, value: string | null) {
  if (!value || value[43] !== '.' || sign(secret, ref, value.slice(44)) !== value.slice(0, 43)) {
    return
  }
  try {
    return ticketSchema.safeParse(JSON.parse(value.slice(44))).data
  } catch {
    // 损坏的交接与不存在的引用对访问者同样不可见。
    return undefined
  }
}

export const openHandoff = Effect.fn('external.open')(function* (ref: string) {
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
    ticket.grant.subject !== actor.id ||
    ticket.departmentId !== actor.departmentId ||
    ticket.expires <= (yield* Clock.currentTimeMillis)
  ) {
    return yield* missing
  }
  yield* checkQuota(actor.id, ticket.grant.clientId, 'request')
  const grant = yield* recheckDelegation(authority, ticket.grant).pipe(
    Effect.mapError(() => missing),
  )
  const access = yield* resolveAccess(grant, ticket.callId)
  const { target } = ticket
  if (
    access.actor.departmentId !== ticket.departmentId ||
    (target.kind === 'draft' && !access.canDraft)
  ) {
    return yield* missing
  }
  const result: z.infer<typeof DictHandoffSchema> = yield* match(target)
    .with({ kind: 'page' }, (page) => Effect.succeed(page))
    .with({ kind: 'detail' }, ({ id, code }) =>
      Effect.gen(function* () {
        const dict = yield* getDictTypeById(id)
        if (dict.code !== code) {
          return yield* missing
        }
        return { kind: 'detail', dict } as const
      }),
    )
    .with({ kind: 'draft' }, (draft) =>
      Effect.map(exactDictQuery.execute(draft.draft), (existing) =>
        existing ? ({ kind: 'occupied' } as const) : draft,
      ),
    )
    .exhaustive()
  if (ticket.expires <= (yield* Clock.currentTimeMillis)) {
    return yield* missing
  }
  yield* recordAccess(access, 'open', result.kind)
  return result
})

export const delegationCheckLayer = Layer.effect(
  DelegationCheck,
  Effect.map(ExternalAuthority, (config) =>
    Effect.fnUntraced(function* (value: unknown, actorId: string, client: string) {
      const grant = delegationSchema.safeParse(value)
      if (
        !config ||
        !grant.success ||
        grant.data.subject !== actorId ||
        grant.data.clientId !== client
      ) {
        return yield* appError('UNAUTHORIZED')
      }
      const checked = yield* recheckDelegation(config, grant.data)
      if (!checked.scopes.includes('dict:read') || !checked.scopes.includes('dict:propose')) {
        return yield* appError('UNAUTHORIZED')
      }
    }),
  ),
)
