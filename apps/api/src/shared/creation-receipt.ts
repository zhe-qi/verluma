import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { SessionStoreService } from '#infra/session-store'
import { isPermission } from '@verluma/authz/actions'

import { lockApprovalBusinessActor } from './approval-bindings.ts'
import {
  binding,
  CreationReview,
  confirmation,
  confirmedPayload,
  expired,
  readEntry,
  receipt,
  type Kind,
} from './creation-binding.ts'
import { currentInstant } from './current-instant.ts'
import { authorizeAction } from './data-scope/access.ts'
import { appError } from './errors.ts'
import { CurrentActor, CurrentRequestContext } from './request-context.ts'

/** 新增、审计、操作收据和重放时的当前版本核查共用事务。未登记的普通新增无需表单任务。 */
export const createOnce = Effect.fnUntraced(function* <A, E, R, F, S>(
  kind: Kind,
  operationId: string,
  runId: string | undefined,
  input: unknown,
  create: Effect.Effect<{ id: string; version?: string }, E, R>,
  reload: (id: string, actorId: string, version?: string) => Effect.Effect<A, F, S>,
) {
  const db = yield* DbService
  const request = yield* CurrentRequestContext
  const initial = yield* CurrentActor
  if (!request?.sessionId || request.user?.id !== initial.id) {
    return yield* appError('UNAUTHORIZED')
  }
  const { sessionId } = request
  const review = yield* CreationReview
  // 在事务外只判断是否需要能同时锁住资料代次的连接。授权和凭据仍以事务内重读为准。
  let transaction = db.withTransaction
  if (runId && review?.withTransaction) {
    const { scope, confirmationScope, key } = yield* binding(kind, operationId)
    const entry = yield* readEntry(confirmationScope, key, false)
    if (
      confirmation.safeParse(entry?.body).data?.reference &&
      (yield* readEntry(scope, key, false))?.status !== 'succeeded'
    ) {
      transaction = review.withTransaction
    }
  }
  return yield* transaction(
    Effect.gen(function* () {
      const actor = yield* lockApprovalBusinessActor(
        initial.id,
        kind === 'dict' ? 'dict:write' : 'notice:write',
      )
      const sessions = yield* SessionStoreService
      if (!(yield* sessions.hasActiveSession(sessionId, actor.id, { lock: true }))) {
        return yield* appError('UNAUTHORIZED')
      }
      return yield* Effect.gen(function* () {
        const idempotency = yield* IdempotencyService
        const { scope, reservationScope, confirmationScope, key, session } = yield* binding(
          kind,
          operationId,
        )
        const entry = yield* readEntry(confirmationScope, key)
        if (!entry && !runId && (yield* readEntry(reservationScope, key))) {
          return yield* expired()
        }
        const grant =
          entry?.status === 'succeeded' ? confirmation.safeParse(entry.body).data : undefined
        if (entry || runId) {
          if (
            !grant ||
            !runId ||
            request.authMode !== 'cookie' ||
            !isPermission(grant.permission)
          ) {
            return yield* expired()
          }
          yield* authorizeAction(kind === 'dict' ? 'dict:read' : 'notice:read')
          yield* authorizeAction(grant.permission)
          // 仅可重放既有确认。缺失、失效时绝不从本次新增请求补签确认。
          yield* idempotency.execute(
            {
              scope: confirmationScope,
              key,
              payload: confirmedPayload(actor, session, runId, input, grant.reference),
            },
            Effect.fail(expired()),
          )
        }
        const { response } = yield* idempotency.execute(
          { scope, key, payload: { session, input, runId } },
          Effect.gen(function* () {
            if (grant && Temporal.Instant.compare(grant.expiresAt, yield* currentInstant) <= 0) {
              return yield* expired()
            }
            // 只有首次业务写入需要当前资料。已确认成功的幂等重放仍可按原回执查账。
            if (
              grant?.reference &&
              (!review ||
                (review.withTransaction && transaction !== review.withTransaction) ||
                !(yield* review.validate({ ...grant.reference, lock: true })))
            ) {
              return yield* expired()
            }
            const created = yield* create
            return { status: 201, body: { ...created, session, runId } }
          }),
        )
        const proof = receipt.safeParse(response.body).data
        if (!proof || proof.session !== session || proof.runId !== runId) {
          return yield* expired()
        }
        return yield* reload(proof.id, actor.id, proof.version)
      }).pipe(
        Effect.provideService(CurrentActor, actor),
        Effect.provideService(CurrentRequestContext, { ...request, user: actor }),
      )
    }),
  )
})
