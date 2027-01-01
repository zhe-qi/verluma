import { z } from 'zod'

import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema, UuidSchema } from '#core/primitives'

import { ProposalLookupSchema } from '../proposals/schema.ts'
import {
  AiMemoryStateSchema,
  ChangeAiMemorySchema,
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
  AiTaskMessageSchema,
  AiTaskPreferencePointerSchema,
  AiProposalProgressSchema,
  SetAiTaskPreferencesSchema,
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

// 流式回答和历史回放均使用最新授权。
const aiProcedure = adminProcedure('ai:use', { freshIdentity: true })
const aiAuditProcedure = adminProcedure('ai:audit:read', { freshIdentity: true })

export const contract = {
  getMemory: aiProcedure
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/memory',
        summary: '查看本人独立保存的展示偏好和同步状态',
        tags: ['AI 助手'],
      }),
    )
    .input(z.strictObject({}))
    .output(AiMemoryStateSchema),
  changeMemory: aiProcedure
    .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/memory',
        summary: '明确保存、暂停使用或删除本人的展示偏好',
        tags: ['AI 助手'],
      }),
    )
    .input(ChangeAiMemorySchema)
    .output(AiMemoryStateSchema),
  setTaskPreferences: aiProcedure
    .errors(pickOrpcErrors(['CONFLICT']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/task-preferences',
        summary: '确认、纠正或撤销本人任务的回答偏好，首次版本为零，传空值撤销',
        tags: ['AI 助手'],
      }),
    )
    .input(SetAiTaskPreferencesSchema)
    .output(AiTaskPreferencePointerSchema),
  reconcileProposal: aiProcedure
    .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/ai/proposals/reconcile',
        summary: '按本人原会话和用户消息查账，不重提或确认任何操作',
        tags: ['AI 助手'],
      }),
    )
    .input(AiTaskMessageSchema)
    .output(AiProposalProgressSchema),
  finishFormRun: audited(
    aiProcedure
      .errors(
        pickOrpcErrors([
          'CONFLICT',
          'RATE_LIMITED',
          'IDEMPOTENCY_IN_FLIGHT',
          'IDEMPOTENCY_KEY_MISMATCH',
        ]),
      )
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ai/forms/{runId}/receipt',
          summary: '核对人工保存或取消结果，查询时可封存已到期且未登记的公告操作',
          tags: ['AI 助手'],
        }),
      )
      .input(FinishFormRunInputSchema)
      .output(FormRunResultSchema),
    { resource: 'ai_run', action: 'ai:reconcile-notice-save' },
  ),
  disableSelectionResult: aiProcedure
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
    aiProcedure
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
  previewDisableSelection: aiProcedure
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
  syncDisableSelection: aiProcedure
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
  explainProposal: aiProcedure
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
  verifyUserSelection: aiProcedure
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
  startRun: aiProcedure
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
  continueRun: audited(
    aiProcedure
      .errors(
        pickOrpcErrors([
          'CONFLICT',
          'RATE_LIMITED',
          'IDEMPOTENCY_IN_FLIGHT',
          'IDEMPOTENCY_KEY_MISMATCH',
        ]),
      )
      .meta(
        contractRoute({
          method: 'POST',
          path: '/ai/runs/{runId}/continue',
          summary: '提交页面回执或补充信息，登记前复核当前目标与所需资料',
          tags: ['AI 助手'],
        }),
      )
      .input(ContinueAiRunInputSchema)
      .output(AiRunSchema),
    { resource: 'ai_run', action: 'ai:reconcile-dict-save' },
  ),
  predictMessage: aiProcedure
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
  listModels: aiProcedure
    .meta(
      contractRoute({
        method: 'GET',
        path: '/ai/models',
        summary: '查询可用的 AI 模型',
        tags: ['AI 助手'],
      }),
    )
    .output(AiModelsSchema),
  listConversations: aiProcedure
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
  getConversation: aiProcedure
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
  listMessages: aiProcedure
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
  renameConversation: aiProcedure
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
  removeConversation: aiProcedure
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
  listAuditConversations: aiAuditProcedure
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
  listAuditMessages: aiAuditProcedure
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
  listAuditToolExecutions: aiAuditProcedure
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
