import { randomUUID } from 'node:crypto'

import { Effect } from 'effect'

import { aiAuthority } from '#features/ai/logic'
import { workbench } from '#features/dashboard/service'
import { AiService } from '#infra/ai.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { AiCapabilityRegistry } from '#shared/ai-capabilities'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { digest } from '#shared/proposal-digest'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { AiClarificationPointerSchema, UuidSchema, workbenchEntries } from '@verluma/contract'

import {
  clarificationBinding,
  clarificationGoal,
  clarificationState,
  type ClarificationBinding,
  type ClarificationGoal,
  type ClarificationPointer,
} from './ai.logic.ts'
import {
  clearClarificationRepo,
  consumeClarificationRepo,
  insertRunRepo,
  lockClarificationConversationRepo,
  lockRunRepo,
} from './repo.ts'

export type { ClarificationBinding, ClarificationGoal, ClarificationPointer }

const changed = () => appError('CONFLICT', { resource: '助手待答问题' })
const lifetime = { minutes: 5 }

const lockContext = Effect.fnUntraced(function* (binding: ClarificationBinding) {
  const actor = yield* CurrentActor
  const request = yield* CurrentRequestContext
  const sessionId = UuidSchema.safeParse(request?.sessionId).data
  if (request?.authMode !== 'cookie' || request.user?.id !== actor.id || !sessionId) {
    return yield* appError('UNAUTHORIZED')
  }
  const model = (yield* AiService).resolveModel(binding.modelId)
  const page = (yield* AiCapabilityRegistry).getPage(binding.pathname)
  if (!model?.supportsTools || model.egressPolicyId !== binding.egressPolicyId || !page) {
    return yield* changed()
  }
  const current = yield* lockApprovalBusinessActor(actor.id, 'ai:use')
  const authority = aiAuthority(current)
  if (actor.departmentId !== current.departmentId || aiAuthority(actor) !== authority) {
    return yield* changed()
  }
  const sessions = yield* SessionStoreService
  if (!(yield* sessions.hasActiveSession(sessionId, actor.id, { lock: true }))) {
    return yield* appError('UNAUTHORIZED')
  }
  if (!(yield* lockClarificationConversationRepo(binding, actor))) {
    return yield* changed()
  }
  const context = { ...request, user: current }
  yield* authorizeAction(page.permission).pipe(
    Effect.provideService(CurrentRequestContext, context),
  )
  return {
    actor,
    page,
    context,
    session: digest([sessionId, authority]),
  }
})

const checkGoal = Effect.fnUntraced(function* (
  { page, context }: Effect.Success<ReturnType<typeof lockContext>>,
  goal: ClarificationGoal,
) {
  switch (goal.type) {
    case 'scope':
      if (goal.destination) {
        const target = (yield* AiCapabilityRegistry).getPage(goal.destination)
        if (target?.permission !== 'user:read' || !target.search?.includes('status')) {
          return false
        }
        yield* authorizeAction(target.permission).pipe(
          Effect.provideService(CurrentRequestContext, context),
        )
        return true
      }
      return page.pathname === '/system/users' && page.permission === 'user:read'
    case 'form':
      if (!page.form) {
        return false
      }
      yield* authorizeAction(page.form.permission).pipe(
        Effect.provideService(CurrentRequestContext, context),
      )
      return true
    case 'layout': {
      const view = yield* workbench()
      if (view.readOnly || view.revision !== goal.revision) {
        return false
      }
      const candidates = workbenchEntries(view.definition).filter(
        ({ id, card }) => card.type !== 'Hidden' && goal.ids.includes(id),
      )
      return goal.ids.every((id, index) => id === candidates[index]?.id)
    }
  }
})

export const saveClarification = Effect.fn('ai.saveClarification')(function* (
  binding: ClarificationBinding,
  goal: ClarificationGoal,
) {
  const view = clarificationBinding.safeParse(binding).data
  const target = clarificationGoal.safeParse(goal).data
  if (!view || !target) {
    return yield* appError('VALIDATION_ERROR')
  }
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const locked = yield* lockContext(view)
      if (!(yield* checkGoal(locked, target))) {
        return yield* changed()
      }
      const { actor, context, session } = locked
      const { conversationId, modelId, egressPolicyId, pathname, tabId, viewVersion } = view
      const previous = yield* clearClarificationRepo(actor.id, conversationId)
      const now = yield* currentInstant
      const row = yield* insertRunRepo({
        actorId: actor.id,
        departmentId: actor.departmentId,
        traceId: context.traceId,
        tabId,
        viewVersion,
        version: (previous ?? 0) + 1,
        callId: randomUUID(),
        createdAt: now,
        expiresAt: now.add(lifetime),
        state: {
          type: 'clarification',
          conversationId,
          modelId,
          egressPolicyId,
          pathname,
          session,
          goal: target,
        },
      })
      return { runId: row.id, version: row.version }
    }),
  )
})

export const takeClarification = Effect.fn('ai.takeClarification')(function* (
  binding: ClarificationBinding,
  pointer: ClarificationPointer,
  consume: boolean,
) {
  const view = clarificationBinding.safeParse(binding).data
  const cursor = AiClarificationPointerSchema.safeParse(pointer).data
  if (!view || !cursor || typeof consume !== 'boolean') {
    return undefined
  }
  const db = yield* DbService
  return yield* db
    .withTransaction(
      Effect.gen(function* () {
        const locked = yield* lockContext(view)
        const { actor, session } = locked
        const row = yield* lockRunRepo({ ...view, ...cursor }, actor.id, actor.departmentId)
        const state = clarificationState.safeParse(row.state).data
        if (
          !state ||
          row.version !== cursor.version ||
          state.conversationId !== view.conversationId ||
          state.modelId !== view.modelId ||
          state.egressPolicyId !== view.egressPolicyId ||
          state.pathname !== view.pathname ||
          state.session !== session ||
          !row.expiresAt.equals(row.createdAt.add(lifetime)) ||
          !(yield* checkGoal(locked, state.goal))
        ) {
          return undefined
        }
        const now = yield* currentInstant
        if (
          Temporal.Instant.compare(now, row.createdAt) < 0 ||
          Temporal.Instant.compare(now, row.expiresAt) >= 0
        ) {
          return undefined
        }
        if (consume && !(yield* consumeClarificationRepo(row))) {
          return undefined
        }
        return state.goal
      }),
    )
    .pipe(
      Effect.catchIf(
        ({ code }) =>
          [
            'UNAUTHORIZED',
            'ACCOUNT_DISABLED',
            'PASSWORD_CHANGE_REQUIRED',
            'TWO_FACTOR_REQUIRED',
            'FORBIDDEN',
            'NOT_FOUND',
            'CONFLICT',
          ].includes(code),
        () => Effect.succeed(undefined),
      ),
    )
})
