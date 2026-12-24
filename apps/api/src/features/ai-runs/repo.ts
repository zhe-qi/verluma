import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import type { ContinueAiRunInput } from '@verluma/contract'
import { aiConversations, aiRuns } from '@verluma/db/schema'

import type { ClarificationBinding, ClarificationState } from './ai.logic.ts'
import type { FormState, RunState, SelectionState } from './logic.ts'

export type RunRow = typeof aiRuns.$inferSelect

export const insertRunRepo = Effect.fnUntraced(function* (
  input: typeof aiRuns.$inferInsert & {
    state: RunState | SelectionState | FormState | ClarificationState
  },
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

// 先锁会话，再访问待答行。即使首次提问尚无任务行，并发保存、领取和归档也有同一把锁。
export const lockClarificationConversationRepo = Effect.fnUntraced(function* (
  binding: ClarificationBinding,
  actor: { id: string; departmentId: string | null },
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: aiConversations.id })
      .from(aiConversations)
      .where(
        and(
          eq(aiConversations.id, binding.conversationId),
          eq(aiConversations.userId, actor.id),
          sql`${aiConversations.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
          eq(aiConversations.status, 'active'),
          isNull(aiConversations.deletedAt),
          eq(aiConversations.modelId, binding.modelId),
          eq(aiConversations.egressPolicyId, binding.egressPolicyId),
          binding.messageCount === undefined
            ? undefined
            : eq(aiConversations.messageCount, binding.messageCount),
        ),
      )
      .for('update'),
  )
  return Boolean(row)
})

export const clearClarificationRepo = Effect.fnUntraced(function* (
  actorId: string,
  conversationId: string,
) {
  const db = yield* DbService
  const [previous] = yield* db.use((d) =>
    d
      .delete(aiRuns)
      .where(
        and(
          eq(aiRuns.actorId, actorId),
          sql`${aiRuns.state}->>'type' = 'clarification'`,
          sql`${aiRuns.state}->>'conversationId' = ${conversationId}`,
        ),
      )
      .returning({ version: aiRuns.version }),
  )
  return previous?.version
})

export const consumeClarificationRepo = Effect.fnUntraced(function* (row: RunRow) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [consumed] = yield* db.use((d) =>
    d
      .delete(aiRuns)
      .where(
        and(
          eq(aiRuns.id, row.id),
          eq(aiRuns.version, row.version),
          eq(aiRuns.callId, row.callId),
          gt(aiRuns.expiresAt, now),
        ),
      )
      .returning({ id: aiRuns.id }),
  )
  return Boolean(consumed)
})
