import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'

import { DbService, type DrizzleDb } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import { appError } from '#shared/errors'
import { keywordFilter, resolveWindowPage, windowTotalCountSql } from '#shared/sql-filters'
import {
  type AiToolProjectionSourceSchema,
  type ListAiAuditConversationsInput,
  type ListAiAuditToolExecutionsInput,
  type ListAiConversationsInput,
  type ListAiMessagesInput,
  type RenameAiConversationInput,
} from '@verluma/contract'
import {
  aiConversations,
  aiMessages,
  aiRuns,
  aiToolExecutionAuditLogs,
  aiToolExecutions,
  auditLogs,
} from '@verluma/db/schema'

import type { TaskRule } from './ai.logic.ts'
import { AI_APPROVAL_TRANSITIONS, type AiApprovalTrigger } from './logic.ts'

const conversationSort = {
  createdAt: aiConversations.createdAt,
  lastMessageAt: aiConversations.lastMessageAt,
}

function personalConversationFilter(userId: string) {
  return and(eq(aiConversations.userId, userId), isNull(aiConversations.deletedAt))
}

function auditConversationFilter(scope: DataScopePlan) {
  return toScopeSql(scope, {
    departmentIdCol: aiConversations.departmentId,
    ownerIdCol: aiConversations.userId,
  })
}

function auditExecutionFilter(scope: DataScopePlan) {
  return toScopeSql(scope, {
    departmentIdCol: aiToolExecutions.departmentId,
    ownerIdCol: aiToolExecutions.actorId,
  })
}

type ConversationAccess =
  | { userId: string }
  | { scope: DataScopePlan; filters?: ListAiAuditConversationsInput }

export const listConversationsRepo = Effect.fnUntraced(function* (
  input: ListAiConversationsInput,
  access: ConversationAccess,
) {
  const db = yield* DbService
  const audit = 'scope' in access ? access.filters : undefined
  const whereClause = and(
    'scope' in access
      ? auditConversationFilter(access.scope)
      : personalConversationFilter(access.userId),
    keywordFilter(input.keyword, [aiConversations.title]),
    audit?.userId ? eq(aiConversations.userId, audit.userId) : undefined,
    audit?.departmentId ? eq(aiConversations.departmentId, audit.departmentId) : undefined,
    audit?.status ? eq(aiConversations.status, audit.status) : undefined,
  )
  const sort = conversationSort[input.sortBy ?? 'lastMessageAt']
  const order = input.sortOrder === 'asc' ? asc : desc
  const entries = yield* db.use((d) =>
    d
      .select({ row: aiConversations, totalCount: windowTotalCountSql() })
      .from(aiConversations)
      .where(whereClause)
      .orderBy(order(sort), order(aiConversations.id))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
  )
  return yield* resolveWindowPage(entries, input.page, () =>
    db.use((d) => d.$count(aiConversations, whereClause)),
  )
})

export const findConversationRepo = Effect.fnUntraced(function* (
  id: string,
  access: ConversationAccess,
) {
  const db = yield* DbService
  const rows = yield* db.use((d) =>
    d
      .select()
      .from(aiConversations)
      .where(
        and(
          eq(aiConversations.id, id),
          'scope' in access
            ? auditConversationFilter(access.scope)
            : personalConversationFilter(access.userId),
        ),
      )
      .limit(1),
  )
  return rows[0] ?? null
})

export const renameConversationRepo = Effect.fnUntraced(function* (
  input: RenameAiConversationInput,
  userId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(aiConversations)
      .set({ title: input.title, updatedAt: now })
      .where(and(eq(aiConversations.id, input.id), personalConversationFilter(userId)))
      .returning(),
  )
  return rows[0] ?? null
})

export const removeConversationRepo = Effect.fnUntraced(function* (id: string, userId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  const rows = yield* db.use((d) =>
    d
      .update(aiConversations)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(aiConversations.id, id), personalConversationFilter(userId)))
      .returning({ id: aiConversations.id }),
  )
  return rows[0] ?? null
})

export const listMessagesRepo = Effect.fnUntraced(function* (
  input: ListAiMessagesInput,
  beforeSequence: number | null,
) {
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select()
      .from(aiMessages)
      .where(
        and(
          eq(aiMessages.conversationId, input.id),
          beforeSequence === null ? undefined : lt(aiMessages.sequence, beforeSequence),
        ),
      )
      .orderBy(desc(aiMessages.sequence))
      .limit(input.limit + 1),
  )
})

const executionWithSource = {
  execution: aiToolExecutions,
  sourceMessageId: aiMessages.id,
  sourceExecutionIds: aiMessages.sourceExecutionIds,
}
const assistantSource = and(
  eq(aiMessages.id, aiToolExecutions.messageId),
  eq(aiMessages.conversationId, aiToolExecutions.conversationId),
  eq(aiMessages.role, 'assistant'),
)

export const listPendingApprovalsRepo = Effect.fnUntraced(function* (
  conversationId: string,
  actorId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.use((d) =>
    d
      .select(executionWithSource)
      .from(aiToolExecutions)
      .leftJoin(aiMessages, assistantSource)
      .where(
        and(
          eq(aiToolExecutions.conversationId, conversationId),
          eq(aiToolExecutions.actorId, actorId),
          eq(aiToolExecutions.riskTier, 'write'),
          eq(aiToolExecutions.approvalStatus, 'pending'),
          eq(aiToolExecutions.executionStatus, 'pending'),
          gt(aiToolExecutions.expiresAt, now),
        ),
      )
      .orderBy(asc(aiToolExecutions.createdAt), asc(aiToolExecutions.id)),
  )
})

function queryExecutionsWithSources(
  conversationId: string,
  executionIds: readonly string[],
  options: { readonly actorId?: string; readonly includeSources: boolean },
) {
  return Effect.gen(function* () {
    if (executionIds.length === 0) {
      return []
    }
    const db = yield* DbService
    const requested = inArray(aiToolExecutions.id, executionIds)
    const actorFilter =
      options.actorId !== undefined
        ? sql` and ${aiToolExecutions.actorId} = ${options.actorId}`
        : sql``
    // UNION 对执行单 ID 去重并终止环；个人回放每一级都限制同会话、同操作者和触发消息。
    const reachable = options.includeSources
      ? sql`${aiToolExecutions.id} in (
      with recursive sources(id) as (
        select ${aiToolExecutions.id} from ${aiToolExecutions}
        where ${requested} and ${aiToolExecutions.conversationId} = ${conversationId}${actorFilter}
        union
        select unnest(${aiMessages.sourceExecutionIds})
        from sources join ${aiToolExecutions} on ${aiToolExecutions.id} = sources.id
        join ${aiMessages} on ${assistantSource}
        where ${aiToolExecutions.riskTier} = 'write' and ${aiToolExecutions.conversationId} = ${conversationId}${actorFilter}
      ) select id from sources
    )`
      : requested
    return yield* db.use((d) =>
      d
        .select(executionWithSource)
        .from(aiToolExecutions)
        .leftJoin(aiMessages, assistantSource)
        .where(
          and(
            eq(aiToolExecutions.conversationId, conversationId),
            options.actorId !== undefined
              ? eq(aiToolExecutions.actorId, options.actorId)
              : undefined,
            reachable,
          ),
        ),
    )
  })
}

export const listReplayExecutionsRepo = Effect.fnUntraced(function* (
  conversationId: string,
  actorId: string,
  executionIds: readonly string[],
  includeSources = false,
) {
  return yield* queryExecutionsWithSources(conversationId, executionIds, {
    actorId,
    includeSources,
  })
})

export const listAuditExecutionClosureRepo = Effect.fnUntraced(function* (
  conversationId: string,
  executionIds: readonly string[],
) {
  return yield* queryExecutionsWithSources(conversationId, executionIds, {
    includeSources: true,
  })
})

export const listAuditMessageExecutionsRepo = Effect.fnUntraced(function* (
  conversationId: string,
  messageIds: readonly string[],
  executionIds: readonly string[],
) {
  if (messageIds.length === 0 && executionIds.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select(executionWithSource)
      .from(aiToolExecutions)
      .leftJoin(aiMessages, assistantSource)
      .where(
        and(
          eq(aiToolExecutions.conversationId, conversationId),
          or(
            messageIds.length ? inArray(aiToolExecutions.messageId, messageIds) : undefined,
            executionIds.length ? inArray(aiToolExecutions.id, executionIds) : undefined,
          ),
        ),
      ),
  )
})

export const listAuditExecutionsRepo = Effect.fnUntraced(function* (
  input: ListAiAuditToolExecutionsInput,
  scope: DataScopePlan,
) {
  const db = yield* DbService
  const hasExecutionFilter = Boolean(
    input.toolName ||
    input.riskTier ||
    input.approvalStatus ||
    input.executionStatus ||
    input.auditLogId ||
    input.keyword,
  )
  const whereClause = and(
    auditConversationFilter(scope),
    // 单会话详情保留逐条遮蔽占位。全局流水和按执行字段筛选时，不暴露越界条目的存在及匹配情况。
    !input.conversationId || hasExecutionFilter ? auditExecutionFilter(scope) : undefined,
    input.conversationId ? eq(aiToolExecutions.conversationId, input.conversationId) : undefined,
    input.toolName ? eq(aiToolExecutions.toolName, input.toolName) : undefined,
    input.riskTier ? eq(aiToolExecutions.riskTier, input.riskTier) : undefined,
    input.approvalStatus ? eq(aiToolExecutions.approvalStatus, input.approvalStatus) : undefined,
    input.executionStatus ? eq(aiToolExecutions.executionStatus, input.executionStatus) : undefined,
    input.auditLogId
      ? inArray(
          aiToolExecutions.id,
          db.adapterDb
            .select({ id: aiToolExecutionAuditLogs.executionId })
            .from(aiToolExecutionAuditLogs)
            .where(eq(aiToolExecutionAuditLogs.auditLogId, input.auditLogId)),
        )
      : undefined,
    keywordFilter(input.keyword, [aiToolExecutions.toolName]),
  )
  const countExecutions = (d: DrizzleDb) =>
    d
      .select({ total: count() })
      .from(aiToolExecutions)
      .innerJoin(aiConversations, eq(aiConversations.id, aiToolExecutions.conversationId))
      .where(whereClause)
  const order = input.sortOrder === 'asc' ? asc : desc
  const entries = yield* db.use((d) => {
    const orderBy = [order(aiToolExecutions.createdAt), order(aiToolExecutions.id)]
    // 先按会话与执行记录的授权范围确定当页，避免窗口缓存全部工具参数和结果。
    const page = d
      .select({
        id: aiToolExecutions.id,
        totalCount: (whereClause === undefined
          ? sql`(${countExecutions(d)})`.mapWith(Number)
          : windowTotalCountSql()
        ).as('page_total'),
      })
      .from(aiToolExecutions)
      .innerJoin(aiConversations, eq(aiConversations.id, aiToolExecutions.conversationId))
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize)
      .as('page')
    return d
      .select({ row: aiToolExecutions, totalCount: page.totalCount })
      .from(page)
      .innerJoin(aiToolExecutions, eq(aiToolExecutions.id, page.id))
      .orderBy(...orderBy)
  })
  return yield* resolveWindowPage(entries, input.page, () =>
    db.use(countExecutions).pipe(Effect.map(([row]) => row?.total ?? 0)),
  )
})

export const listAuditLogLinksRepo = Effect.fnUntraced(function* (executionIds: readonly string[]) {
  if (executionIds.length === 0) {
    return []
  }
  const db = yield* DbService
  return yield* db.use((d) =>
    d
      .select({
        executionId: aiToolExecutionAuditLogs.executionId,
        auditLogId: aiToolExecutionAuditLogs.auditLogId,
      })
      .from(aiToolExecutionAuditLogs)
      .where(inArray(aiToolExecutionAuditLogs.executionId, executionIds))
      .orderBy(asc(aiToolExecutionAuditLogs.executionId), asc(aiToolExecutionAuditLogs.auditLogId)),
  )
})

export const archiveAiConversationRepo = Effect.fnUntraced(function* (id: string, userId: string) {
  const db = yield* DbService
  const now = yield* currentInstant
  yield* db.use((d) =>
    d
      .update(aiConversations)
      .set({ status: 'archived', updatedAt: now })
      .where(
        and(
          eq(aiConversations.id, id),
          personalConversationFilter(userId),
          eq(aiConversations.status, 'active'),
        ),
      ),
  )
})

// 用户消息只接受纯文本输入。第二个部件由服务端生成，独立于发送给模型的消息窗口。
export const latestTaskRuleRepo = Effect.fnUntraced(function* (
  conversationId: string,
  departmentId: string | null,
) {
  const db = yield* DbService
  const [latest] = yield* db.use((d) =>
    d
      .select({ rule: sql<unknown>`${aiMessages.parts}->1` })
      .from(aiMessages)
      .where(
        and(
          eq(aiMessages.conversationId, conversationId),
          eq(aiMessages.role, 'user'),
          sql`${aiMessages.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
        ),
      )
      .orderBy(desc(aiMessages.sequence))
      .limit(1),
  )
  return latest?.rule
})

// 只有原页面的待答指针通过会话、登录和草稿版本核验后才能补读用户明确提供的字段。
export const formRequestRepo = Effect.fnUntraced(function* (
  conversationId: string,
  departmentId: string | null,
  source: string,
) {
  const [row] = yield* (yield* DbService).use((d) =>
    d
      .select({ text: sql<string | null>`${aiMessages.parts}->0->>'text'` })
      .from(aiMessages)
      .where(
        and(
          eq(aiMessages.id, source),
          eq(aiMessages.conversationId, conversationId),
          eq(aiMessages.role, 'user'),
          sql`${aiMessages.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
        ),
      ),
  )
  return row?.text ?? undefined
})

// 只在本会话最近半小时内解析“刚才”。旧审批和受控提案均可能占用目标。
export const recentExportBindingsRepo = Effect.fnUntraced(function* (
  conversationId: string,
  actorId: string,
  departmentId: string | null,
) {
  const db = yield* DbService
  const since = (yield* currentInstant).subtract({ minutes: 30 })
  const approvals = yield* db.use((d) =>
    d
      .select({
        status: aiToolExecutions.executionStatus,
        approval: aiToolExecutions.approvalStatus,
        result: aiToolExecutions.resultSummary,
      })
      .from(aiToolExecutions)
      .where(
        and(
          eq(aiToolExecutions.conversationId, conversationId),
          eq(aiToolExecutions.actorId, actorId),
          sql`${aiToolExecutions.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
          eq(aiToolExecutions.toolName, 'createExportJob'),
          eq(aiToolExecutions.riskTier, 'write'),
          isNotNull(aiToolExecutions.proposalJson),
          gte(aiToolExecutions.createdAt, since),
        ),
      )
      .limit(2),
  )
  const requests = yield* db.use((d) =>
    d
      .select({ id: aiMessages.id })
      .from(aiMessages)
      .where(
        and(
          eq(aiMessages.conversationId, conversationId),
          eq(aiMessages.role, 'user'),
          sql`${aiMessages.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
          gte(aiMessages.createdAt, since),
          sql`${aiMessages.parts}->1->>'operation' = ${aiMessages.id}::text`,
        ),
      )
      .limit(65),
  )
  return { approvals, requests }
})

// 首次回复可能尚未产生卡片。以首次操作号查同一会话所有重试，只认已经生成审批提案的记录。
const hasPriorApproval = Effect.fnUntraced(function* (
  conversationId: string,
  actorId: string,
  operation: string,
) {
  const db = yield* DbService
  const request = alias(aiMessages, 'request')
  const [row] = yield* db.use((d) =>
    d
      .select({ id: aiToolExecutions.id })
      .from(aiToolExecutions)
      .innerJoin(aiMessages, assistantSource)
      .innerJoin(
        request,
        and(
          eq(request.conversationId, aiMessages.conversationId),
          eq(request.role, 'user'),
          sql`${request.sequence} + 1 = ${aiMessages.sequence}`,
        ),
      )
      .where(
        and(
          eq(aiToolExecutions.conversationId, conversationId),
          eq(aiToolExecutions.actorId, actorId),
          eq(aiToolExecutions.riskTier, 'write'),
          isNotNull(aiToolExecutions.proposalJson),
          sql`${request.parts}->1->>'operation' = ${operation}`,
        ),
      )
      .limit(1),
  )
  return !!row
})

export const startAiTurnRepo = Effect.fnUntraced(function* (input: {
  conversationId?: string
  expectedMessages?: number
  taskRule?: TaskRule
  supersede?: boolean
  clearPending?: boolean
  userId: string
  departmentId: string | null
  modelId: string
  egressPolicyId: string
  entryRoute: string | null
  title: string
  messageId: string
  text: string
  traceId: string
}) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const { conversationId, userId, departmentId, modelId, egressPolicyId, title, entryRoute } =
        input
      const [conversation] = conversationId
        ? yield* db.use((d) =>
            d
              .update(aiConversations)
              .set({
                modelId,
                messageCount: sql`greatest(${aiConversations.messageCount}, coalesce((select max(sequence) from ai_messages where conversation_id = ${aiConversations.id}), 0)) + 2`,
                lastMessageAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(aiConversations.id, conversationId),
                  input.expectedMessages === undefined
                    ? undefined
                    : eq(aiConversations.messageCount, input.expectedMessages),
                  personalConversationFilter(userId),
                  sql`${aiConversations.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
                  eq(aiConversations.status, 'active'),
                  eq(aiConversations.egressPolicyId, egressPolicyId),
                ),
              )
              .returning(),
          )
        : yield* db.use((d) =>
            d
              .insert(aiConversations)
              .values({
                userId,
                departmentId,
                modelId,
                egressPolicyId,
                title,
                entryRoute,
                messageCount: 2,
                lastMessageAt: now,
              })
              .returning(),
          )
      if (!conversation) {
        return yield* appError(
          'CONFLICT',
          { resource: 'AI 会话' },
          { message: '会话状态已变更，请重新发起对话' },
        )
      }
      const common = { conversationId: conversation.id, departmentId, traceId: input.traceId }
      const inserted = yield* db.use((d) =>
        d
          .insert(aiMessages)
          .values([
            {
              ...common,
              id: input.messageId,
              role: 'user',
              sequence: conversation.messageCount - 1,
              parts: [
                { type: 'text', text: input.text },
                ...(input.taskRule ? [input.taskRule] : []),
              ],
              searchText: input.text,
            },
            {
              ...common,
              role: 'assistant',
              sequence: conversation.messageCount,
              modelId,
              parts: [],
            },
          ])
          .onConflictDoNothing()
          .returning({ id: aiMessages.id, role: aiMessages.role }),
      )
      const assistant = inserted.find(({ role }) => role === 'assistant')
      if (inserted.length !== 2 || !assistant) {
        return yield* appError('CONFLICT', { resource: 'AI 消息' }, { message: '消息 ID 已提交' })
      }
      // 不能依赖客户端传回旧指针或供应商成功调用取消工具。会话锁与待答保存、领取使用相同次序。
      if (input.clearPending && conversationId) {
        yield* db.use((d) =>
          d
            .delete(aiRuns)
            .where(
              and(
                eq(aiRuns.actorId, userId),
                sql`${aiRuns.state}->>'type' = 'clarification'`,
                sql`${aiRuns.state}->>'conversationId' = ${conversationId}`,
              ),
            ),
        )
      }
      if (input.supersede) {
        yield* db.use((d) =>
          d
            .update(aiToolExecutions)
            .set({
              approvalStatus: 'rejected',
              executionStatus: 'cancelled',
              errorMessage: '用户已变更目标，请按当前目标重新核对。',
              updatedAt: now,
            })
            .where(
              and(
                eq(aiToolExecutions.conversationId, conversation.id),
                eq(aiToolExecutions.actorId, userId),
                eq(aiToolExecutions.riskTier, 'write'),
                eq(aiToolExecutions.approvalStatus, 'pending'),
                eq(aiToolExecutions.executionStatus, 'pending'),
              ),
            ),
        )
      }
      const repeatedApproval = input.taskRule?.repeatOf
        ? yield* hasPriorApproval(conversation.id, userId, input.taskRule.repeatOf)
        : false
      return { conversation, assistantId: assistant.id, repeatedApproval }
    }),
  )
})

export const finishAiTurnRepo = Effect.fnUntraced(function* (
  assistantId: string,
  conversationId: string,
  result: Pick<
    typeof aiMessages.$inferInsert,
    'parts' | 'sourceExecutionIds' | 'searchText' | 'latencyMs'
  > & {
    finishReason: NonNullable<typeof aiMessages.$inferInsert.finishReason>
    inputTokens: number
    outputTokens: number
  },
) {
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      yield* db.use((d) =>
        d
          .select({ id: aiConversations.id })
          .from(aiConversations)
          .where(eq(aiConversations.id, conversationId))
          .for('update'),
      )
      const [message] = yield* db.use((d) =>
        d
          .update(aiMessages)
          .set({
            ...result,
            parts: sql`${aiMessages.parts} || ${JSON.stringify(result.parts)}::jsonb`,
          })
          .where(and(eq(aiMessages.id, assistantId), isNull(aiMessages.finishReason)))
          .returning({ conversationId: aiMessages.conversationId }),
      )
      if (message) {
        const now = yield* currentInstant
        yield* db.use((d) =>
          d
            .update(aiConversations)
            .set({
              totalInputTokens: sql`${aiConversations.totalInputTokens} + ${result.inputTokens}`,
              totalOutputTokens: sql`${aiConversations.totalOutputTokens} + ${result.outputTokens}`,
              updatedAt: now,
            })
            .where(eq(aiConversations.id, message.conversationId)),
        )
      }
    }),
  )
})

export const insertToolExecutionRepo = Effect.fnUntraced(function* (
  input: typeof aiToolExecutions.$inferInsert,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) => d.insert(aiToolExecutions).values(input).returning())
  if (!row) {
    return yield* appError('INTERNAL_SERVER_ERROR')
  }
  return row
})

export const lockActiveConversationRepo = Effect.fnUntraced(function* (
  id: string,
  userId: string,
  departmentId: string | null,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ id: aiConversations.id })
      .from(aiConversations)
      .where(
        and(
          eq(aiConversations.id, id),
          personalConversationFilter(userId),
          eq(aiConversations.status, 'active'),
          sql`${aiConversations.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
        ),
      )
      .for('update'),
  )
  if (!row) {
    return yield* appError('CONFLICT', { resource: 'AI 会话' })
  }
})

export const insertPendingApprovalRepo = Effect.fnUntraced(function* (
  input: typeof aiToolExecutions.$inferInsert & { messageId: string },
  source: Omit<(typeof AiToolProjectionSourceSchema)['_output'], 'executionId'>,
  sourceExecutionIds: string[],
  operation?: string,
) {
  const db = yield* DbService
  // 发卡前仍持有会话锁。同一轮不同工具调用号也只能为该业务目标生成一次审批。
  if (operation && (yield* hasPriorApproval(input.conversationId, input.actorId, operation))) {
    return yield* appError('CONFLICT', { resource: 'AI 审批' })
  }
  const execution = yield* insertToolExecutionRepo(input)
  const part = { type: `tool-${input.toolName}`, executionId: execution.id, ...source }
  const [updated] = yield* db.use((d) =>
    d
      .update(aiMessages)
      .set({
        parts: sql`${aiMessages.parts} || ${JSON.stringify([part])}::jsonb`,
        sourceExecutionIds,
      })
      .where(and(eq(aiMessages.id, input.messageId), isNull(aiMessages.finishReason)))
      .returning({ id: aiMessages.id }),
  )
  if (!updated) {
    return yield* appError('CONFLICT', { resource: 'AI 消息' })
  }
  return execution
})

type ApprovalIdentity = { executionId: string; conversationId: string; actorId: string }

function approvalFilter(input: ApprovalIdentity) {
  return and(
    eq(aiToolExecutions.id, input.executionId),
    eq(aiToolExecutions.conversationId, input.conversationId),
    eq(aiToolExecutions.actorId, input.actorId),
    eq(aiToolExecutions.riskTier, 'write'),
  )
}

export const findApprovalRepo = Effect.fnUntraced(function* (input: ApprovalIdentity) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select(executionWithSource)
      .from(aiToolExecutions)
      .leftJoin(aiMessages, assistantSource)
      .where(approvalFilter(input)),
  )
  return row ?? null
})

export const decideApprovalRepo = Effect.fnUntraced(function* (
  input: ApprovalIdentity & { trigger: AiApprovalTrigger; reason?: string },
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const { approvalStatus, executionStatus } = AI_APPROVAL_TRANSITIONS[input.trigger]
  const [row] = yield* db.use((d) =>
    d
      .update(aiToolExecutions)
      .set({
        approvalStatus,
        executionStatus,
        updatedAt: now,
        ...(input.trigger === 'approve-tool'
          ? { approvedBy: input.actorId, approvedAt: now }
          : { errorMessage: input.reason || null }),
      })
      .where(
        and(
          approvalFilter(input),
          eq(aiToolExecutions.approvalStatus, 'pending'),
          eq(aiToolExecutions.executionStatus, 'pending'),
          gt(aiToolExecutions.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning(),
  )
  return row ?? null
})

export const completeApprovalRepo = Effect.fnUntraced(function* (
  input: ApprovalIdentity,
  auditLogIds: readonly string[],
  resultSummary: typeof aiToolExecutions.$inferInsert.resultSummary,
  durationMs: number,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  if (auditLogIds.length > 0) {
    yield* db.use((d) =>
      d
        .insert(aiToolExecutionAuditLogs)
        .values(auditLogIds.map((auditLogId) => ({ executionId: input.executionId, auditLogId }))),
    )
  }
  const [row] = yield* db.use((d) =>
    d
      .update(aiToolExecutions)
      .set({
        executionStatus: 'succeeded',
        resultSummary,
        durationMs,
        updatedAt: now,
      })
      .where(
        and(
          approvalFilter(input),
          eq(aiToolExecutions.approvalStatus, 'approved'),
          eq(aiToolExecutions.executionStatus, 'running'),
        ),
      )
      .returning(),
  )
  if (!row) {
    return yield* appError('CONFLICT', { resource: 'AI 审批单' })
  }
  return row
})

function pendingApproval(db: DrizzleDb, now: Temporal.Instant) {
  return db
    .select({ id: aiToolExecutions.id })
    .from(aiToolExecutions)
    .where(
      and(
        eq(aiToolExecutions.conversationId, aiConversations.id),
        eq(aiToolExecutions.approvalStatus, 'pending'),
        eq(aiToolExecutions.executionStatus, 'pending'),
        gt(aiToolExecutions.expiresAt, now),
      ),
    )
}

export const deleteExpiredAiBatchRepo = Effect.fnUntraced(function* (
  kind: 'conversations' | 'runs',
  cutoff: Temporal.Instant,
  batchLimit: number,
) {
  const db = yield* DbService
  const source = kind === 'runs' ? aiRuns : aiConversations
  const timestamp = kind === 'runs' ? aiRuns.createdAt : aiConversations.lastMessageAt
  const now = yield* currentInstant
  const result = yield* db.use((d) => {
    const expired = d
      .select({ id: source.id })
      .from(source)
      .where(
        and(
          lt(timestamp, cutoff),
          kind === 'runs' ? undefined : notExists(pendingApproval(d, now)),
        ),
      )
      .orderBy(asc(timestamp), asc(source.id))
      .limit(batchLimit)
      .for('update', { skipLocked: true })
    return d.delete(source).where(inArray(source.id, expired))
  })
  return result.rowCount
})

export const startAiContinuationRepo = Effect.fnUntraced(function* (
  id: string,
  userId: string,
  departmentId: string | null,
  modelId: string,
  egressPolicyId: string,
  traceId: string,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const [conversation] = yield* db.use((d) =>
        d
          .update(aiConversations)
          .set({
            modelId,
            messageCount: sql`greatest(${aiConversations.messageCount}, coalesce((select max(sequence) from ai_messages where conversation_id = ${aiConversations.id}), 0)) + 1`,
            lastMessageAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(aiConversations.id, id),
              personalConversationFilter(userId),
              eq(aiConversations.status, 'active'),
              eq(aiConversations.egressPolicyId, egressPolicyId),
              sql`${aiConversations.departmentId} IS NOT DISTINCT FROM ${departmentId}`,
            ),
          )
          .returning(),
      )
      if (!conversation) {
        return yield* appError('CONFLICT', { resource: 'AI 会话' })
      }
      const [assistant] = yield* db.use((d) =>
        d
          .insert(aiMessages)
          .values({
            conversationId: id,
            departmentId,
            role: 'assistant',
            sequence: conversation.messageCount,
            traceId,
            modelId,
            parts: [],
          })
          .returning({ id: aiMessages.id }),
      )
      if (!assistant) {
        return yield* appError('INTERNAL_SERVER_ERROR')
      }
      return { conversation, assistantId: assistant.id }
    }),
  )
})

export const recordFailedToolRepo = Effect.fnUntraced(function* (
  input: typeof aiToolExecutions.$inferInsert,
) {
  const db = yield* DbService
  const now = yield* currentInstant
  const [row] = yield* db.use((d) =>
    d
      .insert(aiToolExecutions)
      .values(input)
      .onConflictDoUpdate({
        target: [aiToolExecutions.conversationId, aiToolExecutions.toolCallId],
        set: {
          errorCode: input.errorCode,
          updatedAt: now,
          ...(input.snapshotJson !== undefined
            ? { snapshotJson: input.snapshotJson, argsJson: input.argsJson }
            : {}),
        },
        setWhere: and(
          eq(aiToolExecutions.actorId, input.actorId),
          eq(aiToolExecutions.toolName, input.toolName),
          eq(aiToolExecutions.executionStatus, 'failed'),
        ),
      })
      .returning({ id: aiToolExecutions.id }),
  )
  return row?.id ?? null
})

/** 保留期无效时保护所有关联会话的审计，其余审计仍可按自己的保留期清理。 */
export function outsideAiRetention(cutoff: Temporal.Instant | null, now: Temporal.Instant) {
  return (db: DrizzleDb) =>
    notExists(
      db
        .select({ id: aiToolExecutionAuditLogs.auditLogId })
        .from(aiToolExecutionAuditLogs)
        .innerJoin(aiToolExecutions, eq(aiToolExecutions.id, aiToolExecutionAuditLogs.executionId))
        .innerJoin(aiConversations, eq(aiConversations.id, aiToolExecutions.conversationId))
        .where(
          and(
            eq(aiToolExecutionAuditLogs.auditLogId, auditLogs.id),
            cutoff === null
              ? undefined
              : or(gte(aiConversations.lastMessageAt, cutoff), exists(pendingApproval(db, now))),
          ),
        ),
    )
}

export const auditArchiveFields = Effect.fnUntraced(function* (auditIds: readonly string[]) {
  const db = yield* DbService
  const links = yield* db.use((d) =>
    d
      .select({
        auditLogId: aiToolExecutionAuditLogs.auditLogId,
        executionId: aiToolExecutionAuditLogs.executionId,
      })
      .from(aiToolExecutionAuditLogs)
      .where(inArray(aiToolExecutionAuditLogs.auditLogId, auditIds))
      .orderBy(asc(aiToolExecutionAuditLogs.executionId)),
  )
  return new Map(
    Array.from(
      Map.groupBy(links, (link) => link.auditLogId),
      ([id, group]) => [id, { aiExecutionIds: group.map((link) => link.executionId) }] as const,
    ),
  )
})

// 版本、执行凭证和历史卡同事务提交。流结束时另行追加回答及用量。
export const attachWorkbenchReceiptRepo = Effect.fnUntraced(function* (
  assistantId: string,
  part: (typeof aiMessages.$inferInsert)['parts'][number],
  sourceIds: string[],
) {
  const db = yield* DbService
  const [message] = yield* db.use((d) =>
    d
      .update(aiMessages)
      .set({
        parts: sql`${aiMessages.parts} || ${JSON.stringify([part])}::jsonb`,
        sourceExecutionIds: sourceIds,
      })
      .where(
        and(
          eq(aiMessages.id, assistantId),
          eq(aiMessages.role, 'assistant'),
          isNull(aiMessages.finishReason),
        ),
      )
      .returning({ id: aiMessages.id }),
  )
  if (!message) {
    return yield* appError('CONFLICT', { resource: 'AI 消息' })
  }
})
