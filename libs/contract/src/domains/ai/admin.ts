import { z } from 'zod'

import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema, UuidSchema } from '#core/primitives'

import { ProposalLookupSchema } from '../proposals/schema.ts'
import {
  DisableSelectionPreviewSchema,
  DisableSelectionHandoffSchema,
  SubmitDisableSelectionInputSchema,
  PreviewDisableSelectionInputSchema,
  SyncDisableSelectionInputSchema,
  FormRunResultSchema,
  FinishFormRunInputSchema,
  AiConversationDetailSchema,
  AiConversationIdInputSchema,
  AiConversationSchema,
  AiModelsSchema,
  AiRunSchema,
  VerifyUserSelectionInputSchema,
  VerifiedUserSelectionSchema,
  ContinueAiRunInputSchema,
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
  PredictAiMessageInputSchema,
  RenameAiConversationInputSchema,
  StartAiRunInputSchema,
} from './schema.ts'

export const contract = {
  finishFormRun: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/forms/{runId}/receipt',
        summary: '核对人工保存、取消或查询表单交接结果',
        tags: ['AI 助手'],
      }),
    )
    .input(FinishFormRunInputSchema)
    .output(FormRunResultSchema),
  disableSelectionResult: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/disable-selection/result',
        summary: '核对提交结果，未提交时关闭原任务',
        tags: ['AI 助手'],
      }),
    )
    .input(DisableSelectionHandoffSchema)
    .output(z.strictObject({ id: UuidSchema.nullable() })),
  submitDisableSelection: audited(
    adminProcedure('ai:use')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ai/disable-selection/submit',
          summary: '确认完整名单并提交独立复核',
          tags: ['AI 助手'],
        }),
      )
      .input(SubmitDisableSelectionInputSchema)
      .output(ProposalLookupSchema),
    { resource: 'proposal', action: 'proposal:submit' },
  ),
  previewDisableSelection: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/disable-selection/preview',
        summary: '预览本人当前选择的完整停用名单',
        tags: ['AI 助手'],
      }),
    )
    .input(PreviewDisableSelectionInputSchema)
    .output(DisableSelectionPreviewSchema),
  syncDisableSelection: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/disable-selection/sync',
        summary: '同步用户页面选择版本并作废旧预览',
        tags: ['AI 助手'],
      }),
    )
    .input(SyncDisableSelectionInputSchema)
    .output(z.strictObject({ selectionVersion: z.int().positive() })),
  explainProposal: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/proposals/{id}/explain',
        summary: '按本人已提交的操作回执获取一次核对建议',
        tags: ['AI 助手'],
      }),
    )
    .input(ProposalLookupSchema)
    .output(z.strictObject({ hint: z.string() })),
  verifyUserSelection: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/runs/{runId}/selection',
        summary: '复核用户页实际筛选和完整选择',
        tags: ['AI 助手'],
      }),
    )
    .input(VerifyUserSelectionInputSchema)
    .output(VerifiedUserSelectionSchema),
  startRun: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/runs',
        summary: '从字典管理页发起独立助手任务',
        tags: ['AI 助手'],
      }),
    )
    .input(StartAiRunInputSchema)
    .output(AiRunSchema),
  continueRun: adminProcedure('ai:use')
    .errors(pickOrpcErrors(['CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/runs/{runId}/continue',
        summary: '提交任务补充信息或页面回执',
        tags: ['AI 助手'],
      }),
    )
    .input(ContinueAiRunInputSchema)
    .output(AiRunSchema),
  predictMessage: adminProcedure('ai:use')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/conversations/{conversationId}/prediction',
        summary: '根据本人会话最近一次回答预测下一条输入',
        tags: ['AI 助手'],
      }),
    )
    .input(PredictAiMessageInputSchema)
    .output(z.strictObject({ prediction: z.string().min(1).max(30).nullable() })),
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
