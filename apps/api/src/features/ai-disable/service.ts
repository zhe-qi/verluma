import { randomUUID } from 'node:crypto'

import { Effect } from 'effect'
import type { z } from 'zod'

import { newProposalsEnabled } from '#features/proposals/ports'
import {
  lockSelectionActor,
  readSelectionProposal,
  submitSelectionReview,
  trustedProposalSession,
} from '#features/proposals/service'
import { previewDisable } from '#features/users/queries'
import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { digest } from '#shared/proposal-digest'
import {
  type DisableSelectionHandoffSchema,
  type DisableViewSchema,
  PreviewDisableSelectionInputSchema,
  SubmitDisableSelectionInputSchema,
  SyncDisableSelectionInputSchema,
} from '@verluma/contract'

import { lockDisableViewRepo, saveDisableViewRepo, staleSelection } from './repo.ts'

type View = z.infer<typeof DisableViewSchema>
type Task = z.infer<typeof DisableSelectionHandoffSchema>

function key(sessionId: string, actorId: string, task: Task) {
  return digest([
    'disable-selection',
    sessionId,
    actorId,
    task.tabId.toLowerCase(),
    task.viewVersion,
    task.selectionVersion,
    task.runId,
  ])
}

const normalize = Effect.fnUntraced(function* (ids?: string[]) {
  const sorted = ids?.map((id) => id.toLowerCase()).sort()
  if (!sorted || new Set(sorted).size !== sorted.length) {
    return yield* appError('VALIDATION_ERROR')
  }
  return sorted
})

const requireEnabled = Effect.fnUntraced(function* () {
  if (!newProposalsEnabled()) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '当前未开放此操作' })
  }
})

// 交接只登记任务和版本。名单仅由原页面发送，绝不出现在模型工具参数或回复中。
export const startDisableSelection = Effect.fn('ai.startDisableSelection')(function* (input: View) {
  yield* requireEnabled()
  const session = yield* trustedProposalSession()
  return yield* (yield* DbService).withTransaction(
    Effect.gen(function* () {
      const view = yield* lockDisableViewRepo(input, session, true)
      yield* lockSelectionActor()
      if (!view || input.selectionVersion < view.state.selectionVersion) {
        return yield* staleSelection()
      }
      const runId = randomUUID()
      yield* saveDisableViewRepo(
        view.row,
        {
          ...view.state,
          selectionVersion: input.selectionVersion,
          selectionDigest:
            input.selectionVersion === view.state.selectionVersion
              ? view.state.selectionDigest
              : null,
          task: { runId, preview: null },
        },
        session.traceId,
      )
      return { ...input, runId }
    }),
  )
})

export const syncDisableSelection = Effect.fn('ai.syncDisableSelection')(function* (
  input: z.infer<typeof SyncDisableSelectionInputSchema>,
) {
  yield* requireEnabled()
  const ids = yield* normalize(SyncDisableSelectionInputSchema.safeParse(input).data?.ids)
  const session = yield* trustedProposalSession()
  return yield* (yield* DbService).withTransaction(
    Effect.gen(function* () {
      const view = yield* lockDisableViewRepo(input, session, true)
      yield* lockSelectionActor()
      const { selectionVersion } = input
      if (!view || selectionVersion < view.state.selectionVersion) {
        return yield* staleSelection()
      }
      const selectionDigest = digest(ids)
      const newer = selectionVersion > view.state.selectionVersion
      if (!newer && view.state.selectionDigest !== null) {
        if (selectionDigest !== view.state.selectionDigest) {
          return yield* staleSelection()
        }
      } else {
        yield* saveDisableViewRepo(
          view.row,
          {
            ...view.state,
            selectionVersion,
            selectionDigest,
            task: newer ? null : view.state.task,
          },
          newer ? session.traceId : undefined,
        )
      }
      return { selectionVersion }
    }),
  )
})

const requireTask = Effect.fnUntraced(function* (
  view: Effect.Success<ReturnType<typeof lockDisableViewRepo>>,
  input: Task,
  ids: string[],
) {
  if (
    !view ||
    view.state.selectionVersion !== input.selectionVersion ||
    view.state.task?.runId !== input.runId ||
    view.state.selectionDigest !== digest(ids) ||
    Temporal.Instant.compare(view.row.expiresAt, yield* currentInstant) <= 0
  ) {
    return yield* staleSelection()
  }
  return view.state.task
})

export const previewDisableSelection = Effect.fn('ai.previewDisableSelection')(function* (
  input: z.infer<typeof PreviewDisableSelectionInputSchema>,
) {
  yield* requireEnabled()
  const ids = yield* normalize(PreviewDisableSelectionInputSchema.safeParse(input).data?.ids)
  const session = yield* trustedProposalSession()
  return yield* (yield* DbService).withTransaction(
    Effect.gen(function* () {
      const view = yield* lockDisableViewRepo(input, session, false)
      const task = yield* requireTask(view, input, ids)
      const actor = yield* lockSelectionActor(ids)
      const { active, rows: targets } = yield* previewDisable(ids, [actor])
      const retryKey = key(session.sessionId, actor.id, input)
      const hash = digest([retryKey, { kind: 'disable', targets }])
      if (!view || !active || (task.preview && task.preview.digest !== hash)) {
        return yield* staleSelection()
      }
      yield* saveDisableViewRepo(view.row, {
        ...view.state,
        task: { ...task, preview: { ids, digest: hash } },
      })
      return { targets, digest: hash, expiresAt: view.row.expiresAt.toString() }
    }),
  )
})

export const submitDisableSelection = Effect.fn('ai.submitDisableSelection')(function* (
  input: z.infer<typeof SubmitDisableSelectionInputSchema>,
) {
  const ids = yield* normalize(SubmitDisableSelectionInputSchema.safeParse(input).data?.ids)
  const session = yield* trustedProposalSession()
  const reviewerId = input.reviewerId.toLowerCase()
  const retryKey = key(session.sessionId, session.actor.id, input)
  return yield* (yield* DbService).withTransaction(
    Effect.gen(function* () {
      const view = yield* lockDisableViewRepo(input, session, false)
      const actor = yield* lockSelectionActor([...ids, reviewerId])
      const request = { ...input, ids, reviewerId, retryKey }
      const previous = yield* readSelectionProposal(actor, retryKey, request)
      if (previous) {
        return { id: previous }
      }
      yield* requireEnabled()
      const task = yield* requireTask(view, input, ids)
      if (
        !view ||
        !task.preview ||
        task.preview.digest !== input.digest ||
        digest(task.preview.ids) !== digest(ids)
      ) {
        return yield* staleSelection()
      }
      const id = yield* submitSelectionReview(actor, request)
      yield* (yield* AuditService).record('proposal', {
        action: 'proposal:submit',
        resourceId: id,
        afterSnapshot: {
          state: 'review',
          reviewerId,
          count: ids.length,
          digest: input.digest,
          runId: input.runId,
        },
      })
      yield* saveDisableViewRepo(view.row, { ...view.state, task: null })
      return { id }
    }),
  )
})

// 若查询先于丢失响应的提交到达，锁内关闭原任务，确保返回空回执后迟到的请求不能生效。
export const disableSelectionResult = Effect.fn('ai.disableSelectionResult')(function* (
  input: Task,
) {
  const session = yield* trustedProposalSession()
  return yield* (yield* DbService).withTransaction(
    Effect.gen(function* () {
      const view = yield* lockDisableViewRepo(input, session, false)
      const actor = yield* lockSelectionActor()
      const id = yield* readSelectionProposal(actor, key(session.sessionId, actor.id, input))
      if (
        !id &&
        view?.state.task?.runId === input.runId &&
        view.state.selectionVersion === input.selectionVersion &&
        Temporal.Instant.compare(view.row.expiresAt, yield* currentInstant) > 0
      ) {
        yield* saveDisableViewRepo(view.row, { ...view.state, task: null })
      }
      return { id }
    }),
  )
})
