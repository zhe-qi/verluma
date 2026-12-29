import { createHash, createHmac, randomBytes } from 'node:crypto'

import { Effect, Option } from 'effect'
import { z } from 'zod'

import { EnvService } from '#infra/env'
import { RedisService } from '#infra/redis.layer'
import { type StepUp } from '@verluma/contract'

import { appError } from './errors.ts'
import type { RequestContext } from './request-context.ts'

const nonce = () => randomBytes(32).toString('base64url')
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const ticketSchema = z.object({
  operation: z.string().min(1),
  policy: z.enum(['required', 'always', 'mfa']),
  target: z.string(),
  enrolled: z.boolean(),
  managed: z.boolean(),
})
type Ticket = z.infer<typeof ticketSchema>

function ticketDigest({ operation, policy, target, enrolled, managed }: Ticket) {
  return digest([operation, policy, target, enrolled, managed])
}

function key(ctx: RequestContext, kind: 'challenge' | 'proof', token: string) {
  return 'step-up:' + kind + ':' + digest([ctx.authMode, ctx.user?.id, ctx.sessionId, token])
}

export const guardStepUp = Effect.fn('auth.guardStepUp')(function* (
  ctx: RequestContext,
  policy: StepUp,
  path: readonly string[],
  input: unknown,
) {
  if (!ctx.sessionId || !ctx.user) {
    return yield* appError('UNAUTHORIZED')
  }
  const redis = Option.getOrUndefined(yield* Effect.serviceOption(RedisService))
  const env = Option.getOrUndefined(yield* Effect.serviceOption(EnvService))
  if (!redis || !env) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
      why: '身份复验需要共享状态服务和认证配置',
    })
  }
  const reusable = policy === 'required'
  const enrolled = ctx.user.twoFactorEnabled === true
  const operation = path.join('.')
  const ticket: Ticket = {
    operation,
    policy,
    // 重置密码等输入含低熵秘密，共享状态只存带密钥的摘要。
    target: createHmac('sha256', env.BETTER_AUTH_SECRET)
      .update(JSON.stringify(['step-up', path, reusable ? null : input]))
      .digest('base64url'),
    enrolled,
    managed: ctx.user.enterpriseManaged === true,
  }
  const proof = ctx.stepUpProof
  if (proof && /^[\w-]{43}$/.test(proof)) {
    const proofKey = key(ctx, 'proof', proof)
    // 单次凭证先原子核销，即使业务失败也不能复用。
    const stored = reusable ? yield* redis.get(proofKey) : yield* redis.getDel(proofKey)
    if (stored === ticketDigest(ticket)) {
      return
    }
  }
  const challenge = nonce()
  yield* redis.set(key(ctx, 'challenge', challenge), JSON.stringify(ticket), 180)
  return yield* appError('STEP_UP_REQUIRED', undefined, {
    stepUp: {
      challenge,
      operation,
      reusable,
      rpId: new URL(env.ADMIN_ORIGIN).hostname,
      method: enrolled ? 'totp' : policy === 'mfa' || ticket.managed ? 'passkey' : 'password',
    },
  })
})

export const readChallenge = Effect.fnUntraced(function* (ctx: RequestContext, challenge: string) {
  const redis = yield* RedisService
  const challengeKey = key(ctx, 'challenge', challenge)
  const raw = yield* redis.get(challengeKey)
  if (!raw) {
    return yield* appError('STEP_UP_INVALID')
  }
  const parsed = ticketSchema.safeParse(
    yield* Effect.try({
      try: (): unknown => JSON.parse(raw),
      catch: () => appError('STEP_UP_INVALID'),
    }),
  )
  if (
    !parsed.success ||
    parsed.data.managed !== (ctx.user?.enterpriseManaged === true) ||
    parsed.data.enrolled !== (ctx.user?.twoFactorEnabled === true)
  ) {
    return yield* appError('STEP_UP_INVALID')
  }
  return { ticket: parsed.data, challengeKey, raw }
})

export const issueProof = Effect.fnUntraced(function* (ctx: RequestContext, ticket: Ticket) {
  const redis = yield* RedisService
  const proof = nonce()
  yield* redis.set(
    key(ctx, 'proof', proof),
    ticketDigest(ticket),
    ticket.policy === 'required' ? 300 : 60,
  )
  return { proof }
})
