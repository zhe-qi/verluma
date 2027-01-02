import { sql } from 'drizzle-orm'
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

import {
  type AiAuditMessageSchema,
  type AiAuditToolExecutionSchema,
  type AiExecutionSnapshot,
  type AiScopeSnapshot,
  type AiWriteProposal,
} from '@verluma/contract'
import {
  AI_CONVERSATION_STATUSES,
  AI_MESSAGE_ROLES,
  AI_MESSAGE_FINISH_REASONS,
  AI_TOOL_RISK_TIERS,
  AI_APPROVAL_STATUSES,
  AI_TOOL_EXECUTION_STATUSES,
} from '@verluma/contract/enums'

import { baseColumns, pgInstant, pgInstantNow, softDeleteColumns } from '../columns.ts'
import { auditLogs } from './audit-logs.ts'
import { users } from './auth.ts'

export const aiConversationStatusEnum = pgEnum('ai_conversation_status', AI_CONVERSATION_STATUSES)
export const aiMessageRoleEnum = pgEnum('ai_message_role', AI_MESSAGE_ROLES)
export const aiMessageFinishReasonEnum = pgEnum(
  'ai_message_finish_reason',
  AI_MESSAGE_FINISH_REASONS,
)
export const aiToolRiskTierEnum = pgEnum('ai_tool_risk_tier', AI_TOOL_RISK_TIERS)
export const aiApprovalStatusEnum = pgEnum('ai_approval_status', AI_APPROVAL_STATUSES)
export const aiToolExecutionStatusEnum = pgEnum(
  'ai_tool_execution_status',
  AI_TOOL_EXECUTION_STATUSES,
)

/** 页面任务独立留存，不创建占位会话，也不随会话删除。 */
export const aiRuns = pgTable(
  'ai_runs',
  {
    id: baseColumns.id,
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    departmentId: uuid('department_id'),
    tabId: uuid('tab_id').notNull(),
    viewVersion: integer('view_version').notNull(),
    version: integer('version').notNull().default(1),
    callId: uuid('call_id').notNull(),
    lastReceiptHash: text('last_receipt_hash'),
    state: jsonb('state').notNull(),
    traceId: text('trace_id').notNull(),
    createdAt: baseColumns.createdAt,
    expiresAt: pgInstant('expires_at').notNull(),
  },
  (table) => [
    check('ai_runs_version_positive', sql`${table.version} > 0 AND ${table.viewVersion} > 0`),
    index('ai_runs_actor_created_idx').on(table.actorId, table.createdAt.desc()),
    index('ai_runs_created_idx').on(table.createdAt, table.id),
  ],
)

export const aiConversations = pgTable(
  'ai_conversations',
  {
    id: baseColumns.id,
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    departmentId: uuid('department_id'),
    title: text('title').notNull(),
    status: aiConversationStatusEnum('status').notNull().default('active'),
    modelId: text('model_id').notNull(),
    egressPolicyId: text('egress_policy_id').notNull(),
    entryRoute: text('entry_route'),
    messageCount: integer('message_count').notNull().default(0),
    totalInputTokens: integer('total_input_tokens').notNull().default(0),
    totalOutputTokens: integer('total_output_tokens').notNull().default(0),
    lastMessageAt: pgInstantNow('last_message_at'),
    ...softDeleteColumns,
    createdAt: baseColumns.createdAt,
    updatedAt: baseColumns.updatedAt,
  },
  (table) => [
    check('ai_conversations_message_count_non_negative', sql`${table.messageCount} >= 0`),
    check('ai_conversations_input_tokens_non_negative', sql`${table.totalInputTokens} >= 0`),
    check('ai_conversations_output_tokens_non_negative', sql`${table.totalOutputTokens} >= 0`),
    index('ai_conversations_user_active_idx')
      .on(table.userId, table.lastMessageAt.desc())
      .where(sql`${table.deletedAt} IS NULL`),
    index('ai_conversations_dept_created_idx').on(table.departmentId, table.createdAt.desc()),
    index('ai_conversations_retention_idx').on(table.lastMessageAt, table.id),
    index('ai_conversations_created_at_idx').on(table.createdAt.desc()),
  ],
)

type AuditMessage = (typeof AiAuditMessageSchema)['_output']

export const aiMessages = pgTable(
  'ai_messages',
  {
    id: baseColumns.id,
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    departmentId: uuid('department_id'),
    sequence: integer('sequence').notNull(),
    role: aiMessageRoleEnum('role').notNull(),
    parts: jsonb('parts').$type<AuditMessage['parts']>().notNull(),
    sourceExecutionIds: uuid('source_execution_ids').array(),
    searchText: text('search_text').notNull().default(''),
    modelId: text('model_id'),
    finishReason: aiMessageFinishReasonEnum('finish_reason'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    latencyMs: integer('latency_ms'),
    traceId: text('trace_id').notNull(),
    createdAt: baseColumns.createdAt,
  },
  (table) => [
    check('ai_messages_sequence_positive', sql`${table.sequence} >= 1`),
    check('ai_messages_input_tokens_non_negative', sql`${table.inputTokens} >= 0`),
    check('ai_messages_output_tokens_non_negative', sql`${table.outputTokens} >= 0`),
    check('ai_messages_latency_ms_non_negative', sql`${table.latencyMs} >= 0`),
    unique('ai_messages_owner_uq').on(table.conversationId, table.id),
    unique('ai_messages_conversation_sequence_uq').on(table.conversationId, table.sequence),
    index('ai_messages_trace_id_idx').on(table.traceId),
    index('ai_messages_dept_created_idx').on(table.departmentId, table.createdAt.desc()),
  ],
)

type AuditExecution = (typeof AiAuditToolExecutionSchema)['_output']

export const aiToolExecutions = pgTable(
  'ai_tool_executions',
  {
    id: baseColumns.id,
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id').references(() => aiMessages.id, { onDelete: 'set null' }),
    toolCallId: text('tool_call_id').notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    departmentId: uuid('department_id'),
    toolName: text('tool_name').notNull(),
    riskTier: aiToolRiskTierEnum('risk_tier').notNull(),
    requiredPermission: text('required_permission').notNull(),
    argsJson: jsonb('args_json').$type<AuditExecution['argsJson']>().notNull(),
    approvalStatus: aiApprovalStatusEnum('approval_status').notNull(),
    approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: pgInstant('approved_at'),
    expiresAt: pgInstant('expires_at'),
    executionStatus: aiToolExecutionStatusEnum('execution_status').notNull(),
    resultSummary: jsonb('result_summary').$type<AuditExecution['resultSummary']>(),
    scopeSnapshot: jsonb('scope_snapshot').$type<AiScopeSnapshot>(),
    snapshotJson: jsonb('snapshot_json').$type<AiExecutionSnapshot>(),
    proposalJson: jsonb('proposal_json').$type<AiWriteProposal>(),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    durationMs: integer('duration_ms'),
    traceId: text('trace_id').notNull(),
    createdAt: baseColumns.createdAt,
    updatedAt: baseColumns.updatedAt,
  },
  (table) => [
    foreignKey({
      name: 'ai_tool_executions_message_owner_fk',
      columns: [table.conversationId, table.messageId],
      foreignColumns: [aiMessages.conversationId, aiMessages.id],
    }),
    check('ai_tool_executions_duration_ms_non_negative', sql`${table.durationMs} >= 0`),
    unique('ai_tool_executions_conversation_tool_call_uq').on(
      table.conversationId,
      table.toolCallId,
    ),
    index('ai_tool_executions_pending_idx')
      .on(table.actorId, table.approvalStatus, table.expiresAt)
      .where(sql`${table.approvalStatus} = 'pending'`),
    index('ai_tool_executions_created_idx').on(table.createdAt, table.id),
    index('ai_tool_executions_actor_created_idx').on(table.actorId, table.createdAt.desc()),
    index('ai_tool_executions_approved_by_idx')
      .on(table.approvedBy)
      .where(sql`${table.approvedBy} IS NOT NULL`),
    index('ai_tool_executions_dept_created_idx').on(table.departmentId, table.createdAt.desc()),
    index('ai_tool_executions_tool_created_idx').on(table.toolName, table.createdAt.desc()),
    index('ai_tool_executions_message_id_idx').on(table.messageId),
  ],
)

export const aiToolExecutionAuditLogs = pgTable(
  'ai_tool_execution_audit_logs',
  {
    // 执行单可随会话先行清理，审计日志保留这份 ID 快照直至自身归档。
    executionId: uuid('execution_id').notNull(),
    auditLogId: uuid('audit_log_id')
      .notNull()
      .references(() => auditLogs.id, { onDelete: 'cascade' }),
    createdAt: baseColumns.createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.executionId, table.auditLogId] }),
    index('ai_tool_exec_audit_logs_audit_id_idx').on(table.auditLogId),
  ],
)
