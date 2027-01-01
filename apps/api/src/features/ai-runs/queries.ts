import { randomUUID } from 'node:crypto'

import { Effect } from 'effect'
import type { z } from 'zod'

import { workbench } from '#features/dashboard/service'
import { AiService } from '#infra/ai/ai.layer'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { authorityDigest, digest } from '#shared/proposal-digest'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import {
  AiClarificationPointerSchema,
  type AiTaskPreferencePointerSchema,
  UuidSchema,
  workbenchEntries,
} from '@verluma/contract'

import {
  clarificationBinding,
  clarificationGoal,
  clarificationState,
  taskPreferenceState,
  type ClarificationBinding,
  type ClarificationGoal,
  type ClarificationPointer,
} from './ai.logic.ts'
import {
  clearClarificationRepo,
  consumeClarificationRepo,
  insertRunRepo,
  latestTaskPreferenceRepo,
  lockClarificationConversationRepo,
  lockRunRepo,
} from './repo.ts'

export type { ClarificationBinding, ClarificationGoal, ClarificationPointer }

const changed = () => appError('CONFLICT', { resource: '助手待答问题' })
const lifetime = { minutes: 5 }

export const preferenceSession = Effect.gen(function* () {
  const request = yield* CurrentRequestContext
  const actor = yield* CurrentActor
  if (request?.authMode !== 'cookie' || !request.sessionId || request.user?.id !== actor.id) {
    return yield* appError('UNAUTHORIZED')
  }
  return digest([request.sessionId, authorityDigest(actor)])
})

export const currentTaskPreferences = Effect.fn('ai.currentTaskPreferences')(
  function* (conversation: { id: string; modelId: string; egressPolicyId: string }) {
    const request = yield* CurrentRequestContext
    const actor = yield* CurrentActor
    if (request?.authMode !== 'cookie' || !request.sessionId || request.user?.id !== actor.id) {
      return
    }
    const row = yield* latestTaskPreferenceRepo(conversation.id, yield* preferenceSession, actor)
    const state = taskPreferenceState.safeParse(row?.preference.state).data
    if (
      !row ||
      !state ||
      state.sourceAt !== row.sourceAt.toString() ||
      state.modelId !== conversation.modelId ||
      state.egressPolicyId !== conversation.egressPolicyId ||
      Temporal.Instant.compare(row.sourceAt, state.confirmedAt) > 0 ||
      Temporal.Instant.compare(state.confirmedAt, yield* currentInstant) > 0
    ) {
      return
    }
    const { callId, version, expiresAt } = row.preference
    return {
      pointer: { messageId: row.messageId, version, callId },
      preferences: state.preferences,
      expiresAt: expiresAt.toString(),
    }
  },
)

export const readTaskPreference = Effect.fn('ai.readTaskPreference')(function* (
  conversation: { id: string; modelId: string; egressPolicyId: string },
  pointer: z.infer<typeof AiTaskPreferencePointerSchema> | undefined,
  model: { id: string; egressPolicyId: string },
  recheck = false,
) {
  // 客户端只提供版本断言。旧客户端或另一标签页不传指针也必须应用当前只读要求。
  const current = yield* currentTaskPreferences(conversation)
  const active = current?.preferences ? current : undefined
  if (
    (active &&
      (model.id !== conversation.modelId ||
        model.egressPolicyId !== conversation.egressPolicyId)) ||
    ((pointer || recheck) &&
      (active?.pointer.messageId !== pointer?.messageId ||
        active?.pointer.version !== pointer?.version ||
        active?.pointer.callId !== pointer?.callId))
  ) {
    return yield* appError(
      'CONFLICT',
      { resource: '任务偏好' },
      {
        message: '任务偏好已纠正、撤销或不再适用，请核对后继续',
      },
    )
  }
  return active
})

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
  const authority = authorityDigest(current)
  if (actor.departmentId !== current.departmentId || authorityDigest(actor) !== authority) {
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
