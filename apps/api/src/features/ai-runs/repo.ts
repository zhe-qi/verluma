import { and, eq, gt, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import type { ContinueAiRunInput } from '@verluma/contract'
import { aiRuns } from '@verluma/db/schema'

import type { FormState, RunState, SelectionState } from './logic.ts'

export type RunRow = typeof aiRuns.$inferSelect

export const insertRunRepo = Effect.fnUntraced(function* (
  input: typeof aiRuns.$inferInsert & { state: RunState | SelectionState | FormState },
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => d.insert(aiRuns).values(input).returning())
  if (!row) {
    return yield* appError('INTERNAL_SERVER_ERROR', undefined, { why: '创建助手任务未返回记录' })
  }
  return row
})

export const lockRunRepo = Effect.fnUntraced(function* (
  input: Pick<ContinueAiRunInput, 'runId' | 'tabId' | 'viewVersion'>,
  actorId: string,
  departmentId: string | null,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select()
      .from(aiRuns)
      .where(
        and(
          eq(aiRuns.id, input.runId),
          eq(aiRuns.actorId, actorId),
          sql`${aiRuns.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
          eq(aiRuns.tabId, input.tabId),
          eq(aiRuns.viewVersion, input.viewVersion),
        ),
      )
      .for('update'),
  )
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '助手任务' })
  }
  return row
})

export const advanceRunRepo = Effect.fnUntraced(function* (
  row: RunRow,
  state: RunState | SelectionState | FormState,
  callId: string,
  lastReceiptHash: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [advanced] = yield* db.use((d) =>
    d
      .update(aiRuns)
      .set({ state, version: row.version + 1, callId, lastReceiptHash })
      .where(
        and(
          eq(aiRuns.id, row.id),
          eq(aiRuns.version, row.version),
          eq(aiRuns.callId, row.callId),
          gt(aiRuns.expiresAt, now),
        ),
      )
      .returning(),
  )
  if (!advanced) {
    return yield* appError('CONFLICT', { resource: '助手任务' })
  }
  return advanced
})
