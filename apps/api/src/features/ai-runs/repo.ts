import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import type { ContinueAiRunInput } from '@verluma/contract'
import { aiConversations, aiMessages, aiRuns } from '@verluma/db/schema'

import type { ClarificationBinding, ClarificationState, TaskPreferenceState } from './ai.logic.ts'
import type { FormState, RunState, SelectionState } from './logic.ts'

export type RunRow = typeof aiRuns.$inferSelect

export const insertRunRepo = Effect.fnUntraced(function* (
  input: typeof aiRuns.$inferInsert & {
    state: RunState | SelectionState | FormState | ClarificationState | TaskPreferenceState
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
  state: RunState | SelectionState | FormState | TaskPreferenceState,
  callId: string,
  lastReceiptHash: string,
  mode: 'execute' | 'settle' = 'execute',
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
          mode === 'execute' ? gt(aiRuns.expiresAt, now) : undefined,
        ),
      )
      .returning(),
  )
  if (!advanced) {
    return yield* appError('CONFLICT', { resource: '助手任务' })
  }
  return advanced
})

/** 外部读取前在行锁内预扣预算。调用方持原游标，读取完成后再推进一次版本。 */
export const reserveReferenceRepo = Effect.fnUntraced(function* (row: RunRow, state: RunState) {
  const db = yield* DbService
  const [reserved] = yield* db.use((d) =>
    d
      .update(aiRuns)
      .set({ state })
      .where(
        and(eq(aiRuns.id, row.id), eq(aiRuns.version, row.version), eq(aiRuns.callId, row.callId)),
      )
      .returning({ id: aiRuns.id }),
  )
  if (!reserved) {
    return yield* appError('CONFLICT', { resource: '助手任务' })
  }
})

/** 与聊天改口锁定同一会话。取得锁后再单独读取最新规则，避免等待期间沿用旧查询快照。 */
export const lockPageRuleRepo = Effect.fnUntraced(function* (
  conversationId: string,
  actor: { id: string; departmentId: string | null },
) {
  const db = yield* DbService
  const [conversation] = yield* db.use((d) =>
    d
      .select({ id: aiConversations.id })
      .from(aiConversations)
      .where(
        and(
          eq(aiConversations.id, conversationId),
          eq(aiConversations.userId, actor.id),
          sql`${aiConversations.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
          eq(aiConversations.status, 'active'),
          isNull(aiConversations.deletedAt),
        ),
      )
      .for('update'),
  )
  if (!conversation) {
    return
  }
  const [latest] = yield* db.use((d) =>
    d
      .select({ rule: sql<unknown>`${aiMessages.parts}->1` })
      .from(aiMessages)
      .where(
        and(
          eq(aiMessages.conversationId, conversation.id),
          eq(aiMessages.role, 'user'),
          sql`${aiMessages.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
        ),
      )
      .orderBy(desc(aiMessages.sequence))
      .limit(1),
  )
  return latest?.rule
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

const preferenceMessage = sql`${aiMessages.id}::text = coalesce(${aiRuns.state}->>'messageId', ${aiRuns.id}::text)`

export const latestTaskPreferenceRepo = Effect.fnUntraced(function* (
  conversationId: string,
  session: string,
  actor: { id: string; departmentId: string | null },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [row] = yield* db.use((d) =>
    d
      .select({ preference: aiRuns, messageId: aiMessages.id, sourceAt: aiMessages.createdAt })
      .from(aiRuns)
      .innerJoin(aiMessages, preferenceMessage)
      .where(
        and(
          eq(aiRuns.actorId, actor.id),
          eq(aiRuns.tabId, conversationId),
          eq(aiMessages.conversationId, conversationId),
          eq(aiMessages.role, 'user'),
          sql`${aiMessages.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
          sql`${aiRuns.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
          sql`${aiRuns.state}->>'type' = 'taskPreferences'`,
          sql`${aiRuns.state}->>'session' = ${session}`,
          gt(aiRuns.expiresAt, now),
        ),
      )
      .orderBy(desc(aiRuns.createdAt), desc(aiRuns.id))
      .limit(1),
  )
  return row
})

/** 明确重新确认才开始新有效期。旧游标及同一轮并发确认均不可再使用。 */
export const renewTaskPreferenceRepo = Effect.fnUntraced(function* (
  row: RunRow,
  state: TaskPreferenceState,
  callId: string,
  traceId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [renewed] = yield* db.use((d) =>
    d
      .update(aiRuns)
      .set({
        state,
        version: row.version + 1,
        callId,
        traceId,
        lastReceiptHash: null,
        createdAt: now,
        expiresAt: now.add({ hours: 24 }),
      })
      .where(
        and(eq(aiRuns.id, row.id), eq(aiRuns.version, row.version), eq(aiRuns.callId, row.callId)),
      )
      .returning(),
  )
  if (!renewed) {
    return yield* appError('CONFLICT', { resource: '任务偏好' })
  }
  return renewed
})

/** 精确锚定本人会话的用户消息。仅取归属和时间，不把历史正文或工具快照带入偏好。 */
export const readTaskMessageRepo = Effect.fnUntraced(function* (
  input: { conversationId: string; messageId: string },
  actor: { id: string; departmentId: string | null },
  session?: string,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => {
    const query = d
      .select({
        sourceAt: aiMessages.createdAt,
        repeatOf: sql<string | null>`${aiMessages.parts}->1->>'repeatOf'`,
        modelId: aiConversations.modelId,
        egressPolicyId: aiConversations.egressPolicyId,
        preference: aiRuns,
      })
      .from(aiMessages)
      .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
      .leftJoin(
        aiRuns,
        and(
          preferenceMessage,
          eq(aiRuns.tabId, aiConversations.id),
          eq(aiRuns.actorId, actor.id),
          sql`${aiRuns.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
          sql`${aiRuns.state}->>'type' = 'taskPreferences'`,
        ),
      )
      .where(
        and(
          eq(aiMessages.id, input.messageId),
          eq(aiMessages.role, 'user'),
          eq(aiConversations.id, input.conversationId),
          eq(aiConversations.userId, actor.id),
          eq(aiConversations.status, 'active'),
          isNull(aiConversations.deletedAt),
          sql`${aiConversations.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
          sql`${aiMessages.departmentId} IS NOT DISTINCT FROM ${actor.departmentId}`,
        ),
      )
    // 同一账号的设置已持主体锁。先选本登录的旧行，其他登录仅用于分配新行版本。
    return session
      ? query
          .orderBy(desc(sql`${aiRuns.state}->>'session' = ${session}`), desc(aiRuns.version))
          .limit(1)
          .for('update', { of: [aiConversations, aiMessages] })
      : query.limit(1)
  })
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '助手原任务' })
  }
  return row
})
