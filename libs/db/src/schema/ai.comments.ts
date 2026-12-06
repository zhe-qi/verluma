import { describeTable } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { aiConversations, aiMessages, aiToolExecutionAuditLogs, aiToolExecutions } from './ai.ts'

const { id, createdAt, updatedAt } = baseColumnComments

export const aiComments = [
  describeTable(aiConversations, {
    table: 'AI 会话主表',
    columns: {
      id,
      createdAt,
      updatedAt,
      ...softDeleteColumnComments,
      userId: '会话归属用户 ID',
      departmentId: '创建会话时的所属部门',
      title: '会话标题',
      status: '会话状态',
      modelId: '最近实际使用的模型注册 ID',
      egressPolicyId: '创建会话时固定的模型外发策略版本',
      entryRoute: '唤起会话的来源页面路由',
      messageCount: '会话内有效消息条数',
      totalInputTokens: '累计输入 Token 数',
      totalOutputTokens: '累计输出 Token 数',
      lastMessageAt: '最后活跃时间（UTC）',
    },
  }),
  describeTable(aiMessages, {
    table: 'AI 消息明细表',
    columns: {
      id,
      createdAt,
      conversationId: '所属会话 ID',
      departmentId: '触发本条消息时的所属部门',
      sequence: '会话内递增消息序号',
      role: '消息角色',
      parts: '结构化消息片段，工具片段记录执行单与模型投影凭证',
      sourceExecutionIds: '模型输入的直接及传递来源执行单 ID，空数组表示无来源，NULL 表示来源未知',
      searchText: '从消息片段提取的纯文本摘要',
      pageContext: '提问时附带的页面上下文',
      modelId: '实际生成消息的模型注册 ID',
      finishReason: '消息生成结束原因',
      inputTokens: '本轮输入 Token 数',
      outputTokens: '本轮输出 Token 数',
      latencyMs: '首包至结束的总耗时（毫秒）',
      traceId: '请求链路 ID',
    },
  }),
  describeTable(aiToolExecutions, {
    table: 'AI 工具调用与审批审计表',
    columns: {
      id,
      createdAt,
      updatedAt,
      conversationId: '所属会话 ID',
      messageId: '触发工具调用的助手消息 ID',
      toolCallId: '模型生成的工具调用 ID',
      actorId: '发起工具调用的用户 ID',
      departmentId: '发起工具调用时的所属部门',
      toolName: '工具名称',
      riskTier: '工具风险级别',
      requiredPermission: '工具执行所需的业务权限点',
      argsJson: '经契约校验后冻结的工具入参',
      approvalStatus: '审批状态',
      approvedBy: '审批确认人 ID',
      approvedAt: '审批时间（UTC）',
      expiresAt: '待审批过期时间（UTC，写工具通常在发起后 15 分钟过期）',
      executionStatus: '执行状态',
      resultSummary: '结构化结果摘要',
      scopeSnapshot: '工具执行时的数据可见范围快照',
      snapshotJson: '不可变的脱敏卡片与模型投影，含回放所需的读权限和策略凭证',
      proposalJson: '写工具的审批提案，包含目标摘要、改动或创建预览及更新前置条件',
      errorCode: '失败时的业务错误码',
      errorMessage: '失败时的中文说明',
      durationMs: '工具实际执行耗时（毫秒）',
      traceId: '请求链路 ID，仅用于排查',
    },
  }),
  describeTable(aiToolExecutionAuditLogs, {
    table: 'AI 工具执行与业务审计日志关联表',
    columns: {
      executionId: '工具执行单 ID',
      auditLogId: '业务操作产生的精确审计日志 ID',
      createdAt: '建立关联的时间（UTC）',
    },
  }),
] as const
