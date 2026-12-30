import { randomUUID } from 'node:crypto'

import { Clock, Effect } from 'effect'
import type { z } from 'zod'

import {
  digestAiModelProjection,
  withCurrentAiAuthority,
  type AiChatTurn,
} from '#features/ai/service'
import { disabledUserIdsForSelection } from '#features/users/ai.service'
import { AiEnvService } from '#infra/ai/env'
import { DbService } from '#infra/db.layer'
import { resolveSemanticDepartmentForAi } from '#shared/ai/department'
import { currentInstant } from '#shared/current-instant'
import { authorizeAction } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { authorityDigest } from '#shared/proposal-digest'
import { CurrentRequestContext } from '#shared/request-context'
import type { VerifyUserSelectionInputSchema } from '@verluma/contract'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import {
  selectionGoal,
  selectionStateSchema,
  USER_SELECTION_TOOL,
  type SelectionState,
} from './logic.ts'
import { advanceRunRepo, insertRunRepo, lockRunRepo } from './repo.ts'

const changed = () =>
  appError(
    'CONFLICT',
    { resource: '用户选择' },
    {
      message: '筛选、选择或可见账号已变化，请重新查询',
    },
  )
const selectionActor = Effect.gen(function* () {
  if (!hasDepartmentScope) {
    return yield* changed()
  }
  yield* authorizeAction('user:read')
  return yield* authorizeAction('user:write')
})

export const startUserSelection = Effect.fn('ai.startUserSelection')(
  function* (
    turn: AiChatTurn,
    proposal: unknown,
    usage: Omit<SelectionState['usage'], 'activeMs'>,
  ) {
    const task = turn.selectionTask
    const goal = selectionGoal.safeParse(proposal).data
    if (
      !task ||
      !goal ||
      !task.intent.includes(goal.departmentName) ||
      !turn.definitions.some(({ name }) => name === USER_SELECTION_TOOL)
    ) {
      return yield* changed()
    }
    const actor = yield* selectionActor
    const request = yield* CurrentRequestContext
    if (!request) {
      return yield* appError('UNAUTHORIZED')
    }
    const result = yield* resolveSemanticDepartmentForAi(goal.departmentName)
    if (result.kind !== 'resolved') {
      return yield* appError('VALIDATION_ERROR', undefined, {
        message: '请指定唯一可见的部门名称或编码',
      })
    }
    const departmentId = result.department.id
    const ids = yield* disabledUserIdsForSelection(departmentId)
    const now = yield* currentInstant
    const { tabId, viewVersion } = task
    const env = yield* AiEnvService
    const activeMs = Math.max(0, (yield* Clock.currentTimeMillis) - turn.started)
    if (activeMs >= env.AI_STREAM_TIMEOUT_MS) {
      return yield* changed()
    }
    const state: SelectionState = {
      authorityHash: authorityDigest(actor),
      activeLimitMs: env.AI_STREAM_TIMEOUT_MS,
      type: 'disabledUsers',
      departmentId,
      digest: digestAiModelProjection(ids),
      count: ids.length,
      verified: false,
      conversationId: turn.conversation.id,
      modelId: turn.model.id,
      egressPolicyId: turn.model.egressPolicyId,
      usage: { ...usage, activeMs },
    }
    const row = yield* insertRunRepo({
      actorId: actor.id,
      departmentId: actor.departmentId,
      tabId,
      viewVersion,
      traceId: request.traceId,
      callId: randomUUID(),
      createdAt: now,
      expiresAt: now.add({ minutes: 1 }),
      state,
    })
    return {
      runId: row.id,
      callId: row.callId,
      version: row.version,
      tabId,
      viewVersion,
      expiresAt: row.expiresAt.toString(),
      departmentId,
      status: 'disabled' as const,
      ids,
    }
  },
  (program) => withCurrentAiAuthority(program),
)

export const verifyUserSelection = Effect.fn('ai.verifyUserSelection')(
  function* (input: z.infer<typeof VerifyUserSelectionInputSchema>) {
    const actor = yield* selectionActor
    const db = yield* DbService
    // 选中的是账号集合，跨页调整顺序不应使同一回执的重试变成冲突。
    const sortedIds = input.ids.toSorted()
    const hash = digestAiModelProjection({ ...input, ids: sortedIds })
    return yield* db.withTransaction(
      Effect.gen(function* () {
        const row = yield* lockRunRepo(input, actor.id, actor.departmentId)
        const state = selectionStateSchema.safeParse(row.state).data
        if (
          !state ||
          state.authorityHash !== authorityDigest(actor) ||
          state.departmentId !== input.departmentId ||
          Temporal.Instant.compare(row.expiresAt, yield* currentInstant) <= 0 ||
          digestAiModelProjection(sortedIds) !== state.digest
        ) {
          return yield* changed()
        }
        const duplicate = state.verified && row.lastReceiptHash === hash
        if (
          !duplicate &&
          (state.verified || row.version !== input.version || row.callId !== input.callId)
        ) {
          return yield* changed()
        }
        const start = yield* Clock.currentTimeMillis
        const ids = yield* disabledUserIdsForSelection(input.departmentId)
        if (digestAiModelProjection(ids) !== state.digest) {
          return yield* changed()
        }
        state.usage.activeMs += Math.max(0, (yield* Clock.currentTimeMillis) - start)
        if (state.usage.activeMs > (state.activeLimitMs ?? 60_000)) {
          return yield* changed()
        }
        if (duplicate) {
          return { count: ids.length }
        }
        yield* advanceRunRepo(row, { ...state, verified: true }, randomUUID(), hash)
        return { count: ids.length }
      }),
    )
  },
  (program) => withCurrentAiAuthority(program),
)
