import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  AiConversationDetailSchema,
  AiConversationIdInputSchema,
  AiConversationSchema,
  AiModelsSchema,
  GetAiConversationInputSchema,
  ListAiAuditConversationsInputSchema,
  ListAiAuditConversationsOutputSchema,
  ListAiAuditMessagesOutputSchema,
  ListAiAuditToolExecutionsInputSchema,
  ListAiAuditToolExecutionsOutputSchema,
  ListAiConversationsInputSchema,
  ListAiConversationsOutputSchema,
  ListAiMessagesInputSchema,
  ListAiMessagesOutputSchema,
  RenameAiConversationInputSchema,
} from './schema.ts'

export const contract = {
  listModels: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/models',
        summary: '查询可用的 AI 模型',
        tags: ['AI 助手'],
      }),
    )
    .output(AiModelsSchema),
  listConversations: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/conversations',
        summary: '分页查询个人 AI 会话',
        tags: ['AI 助手'],
      }),
    )
    .input(ListAiConversationsInputSchema)
    .output(ListAiConversationsOutputSchema),
  getConversation: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/conversations/{id}',
        summary: '查看个人 AI 会话与有效待审批单',
        tags: ['AI 助手'],
      }),
    )
    .input(GetAiConversationInputSchema)
    .output(AiConversationDetailSchema),
  listMessages: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/conversations/{id}/messages',
        summary: '按当前权限回放个人 AI 会话消息',
        tags: ['AI 助手'],
      }),
    )
    .input(ListAiMessagesInputSchema)
    .output(ListAiMessagesOutputSchema),
  renameConversation: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'PATCH',
        path: '/ai/conversations/{id}',
        summary: '重命名个人 AI 会话',
        tags: ['AI 助手'],
      }),
    )
    .input(RenameAiConversationInputSchema)
    .output(AiConversationSchema),
  removeConversation: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'DELETE',
        path: '/ai/conversations/{id}',
        summary: '删除个人 AI 会话',
        tags: ['AI 助手'],
      }),
    )
    .input(AiConversationIdInputSchema)
    .output(DeleteResultSchema),
  listAuditConversations: adminProcedure('ai:audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/audit/conversations',
        summary: '按数据范围分页查询 AI 会话审计',
        tags: ['安全治理'],
      }),
    )
    .input(ListAiAuditConversationsInputSchema)
    .output(ListAiAuditConversationsOutputSchema),
  listAuditMessages: adminProcedure('ai:audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/audit/conversations/{id}/messages',
        summary: '按数据范围查看 AI 会话消息审计',
        tags: ['安全治理'],
      }),
    )
    .input(ListAiMessagesInputSchema)
    .output(ListAiAuditMessagesOutputSchema),
  listAuditToolExecutions: adminProcedure('ai:audit:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/audit/tool-executions',
        summary: '按数据范围分页查询 AI 工具执行审计',
        tags: ['安全治理'],
      }),
    )
    .input(ListAiAuditToolExecutionsInputSchema)
    .output(ListAiAuditToolExecutionsOutputSchema),
}
