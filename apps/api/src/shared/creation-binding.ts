import { createHash } from 'node:crypto'

import { and, eq, gt } from 'drizzle-orm'
import { Context, Effect } from 'effect'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import { idempotencyKeys } from '@verluma/db/schema'

import { currentInstant } from './current-instant.ts'
import { appError, type AppError } from './errors.ts'
import { CurrentActor, CurrentRequestContext, type AuthenticatedUser } from './request-context.ts'

export type Kind = 'dict' | 'notice'
export const expired = () => appError('CONFLICT', { resource: '保存确认' })
// 仅保存服务端签发的校验凭据，不保存原文、引用或模型提供的字段。
const reviewProof = z.strictObject({
  generation: z.string().min(1).max(256),
  proof: z.string().min(1).max(2048),
})
export type ReviewProof = z.infer<typeof reviewProof>
// 业务写入只需要凭据复核能力。没有安装任何助手或检索模块时，普通新增沿用原事务。
export const CreationReview = Context.Reference<
  | {
      validate: (
        input: ReviewProof & { lock: boolean },
      ) => Effect.Effect<boolean, AppError, CurrentActor>
      withTransaction?: <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | AppError, R>
    }
  | undefined
>('@verluma/api/CreationReview', { defaultValue: () => undefined })
export const confirmation = z.strictObject({
  expiresAt: z.iso.datetime(),
  permission: z.string(),
  reference: reviewProof.optional(),
})
export const receipt = z.strictObject({
  id: z.uuid(),
  session: z.string(),
  runId: z.uuid().optional(),
  version: z.string().optional(),
})

export const binding = Effect.fnUntraced(function* (kind: Kind, operationId: string) {
  const request = yield* CurrentRequestContext
  const actor = yield* CurrentActor
  if (!request?.sessionId || request.user?.id !== actor.id) {
    return yield* appError('UNAUTHORIZED')
  }
  const scope = actor.id + ':' + kind + ':create'
  const session = createHash('sha256')
    .update(JSON.stringify([request.sessionId, actor.departmentId]))
    .digest('hex')
  return {
    key: operationId,
    scope,
    reservationScope: scope + ':reservation',
    confirmationScope: scope + ':confirm',
    session,
    actor,
  }
})

export function confirmedPayload(
  actor: AuthenticatedUser,
  session: string,
  runId: string,
  input: unknown,
  reference?: ReviewProof,
) {
  // 同一账号的任职、权限、范围有变化时，原确认不能继续写入。仅幂等指纹落库。
  const authority = {
    admin: actor.isSuperAdmin,
    departments: [...(actor.departmentIds ?? [])].sort(),
    roles: actor.roles.map((role) => JSON.stringify(role)).sort(),
  }
  return { authority, session, runId, input, ...(reference && { reference }) }
}

export const readEntry = Effect.fnUntraced(function* (scope: string, key: string, lock = true) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [row] = yield* db.use((d) => {
    const query = d
      .select({ status: idempotencyKeys.status, body: idempotencyKeys.responseBody })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.scope, scope),
          eq(idempotencyKeys.key, key),
          gt(idempotencyKeys.expiresAt, now),
        ),
      )
    return lock ? query.for('update') : query
  })
  return row
})
