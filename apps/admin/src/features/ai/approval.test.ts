import { orpc, orpcPublic } from '@/lib/orpc'
import { startupConfigQuery } from '@/lib/startup-config'
import { QueryClient } from '@tanstack/react-query'
import { expect, it, vi } from 'vitest'

import {
  applyExecutionReceipt,
  canDecideApproval,
  invalidateSuccessfulExecution,
  type ApprovalCard,
  type ExecutionReceipt,
} from './approval'

const card: ApprovalCard = {
  visibility: 'current',
  notice: '当前可见结果',
  conversationId: '0195b4e2-0000-7000-8000-000000000701',
  executionId: '0195b4e2-0000-7000-8000-000000000702',
  riskTier: 'write',
  toolName: 'setUserStatus',
  approvalStatus: 'pending',
  executionStatus: 'pending',
  expiresAt: '2026-12-06T12:00:00Z',
  args: { status: 'disabled' },
  result: null,
}

const receipt: ExecutionReceipt = {
  conversationId: '0195b4e2-0000-7000-8000-000000000701',
  executionId: card.executionId,
  toolName: card.toolName,
  approvalStatus: 'approved',
  executionStatus: 'succeeded',
  resultSummary: { status: 'disabled' },
}

it('仅在会话、执行单与工具名一致时更新待审批卡，尊重持久化终态', () => {
  expect(applyExecutionReceipt(card, receipt)).toMatchObject({
    approvalStatus: 'approved',
    executionStatus: 'succeeded',
    result: { status: 'disabled' },
  })
  expect(applyExecutionReceipt(card, { ...receipt, executionId: 'other' })).toBe(card)
  expect(applyExecutionReceipt(card, { ...receipt, conversationId: 'other' })).toBe(card)
  const cancelled = { ...card, approvalStatus: 'rejected', executionStatus: 'cancelled' } as const
  expect(applyExecutionReceipt(cancelled, receipt)).toBe(cancelled)
})

it.each(['approve-tool', 'reject-tool'] as const)(
  '%s 到期或任一状态已终结后不可提交',
  (trigger) => {
    const expires = Date.parse(card.expiresAt!)
    expect(canDecideApproval(card, trigger, expires - 1)).toBe(true)
    expect(canDecideApproval(card, trigger, expires)).toBe(false)
    expect(canDecideApproval({ ...card, approvalStatus: 'rejected' }, trigger, expires - 1)).toBe(
      false,
    )
    expect(canDecideApproval({ ...card, executionStatus: 'failed' }, trigger, expires - 1)).toBe(
      false,
    )
  },
)

it('旧版待审批单只允许在到期前拒绝', () => {
  const legacy = { ...card, legacyPendingNotice: '该审批单来自旧版本，请重新发起' }
  const expires = Date.parse(card.expiresAt!)
  expect(canDecideApproval(legacy, 'approve-tool', expires - 1)).toBe(false)
  expect(canDecideApproval(legacy, 'reject-tool', expires - 1)).toBe(true)
  expect(canDecideApproval(legacy, 'reject-tool', expires)).toBe(false)
})

it.each([
  ['setUserStatus', [orpc.users.list.key()]],
  ['createNoticeDraft', [orpc.notices.list.key()]],
  ['upsertDictItem', [orpc.dicts.listItems.key(), orpcPublic.dicts.getByCode.key()]],
  ['updateSystemParam', [orpc.params.list.key(), startupConfigQuery.queryKey]],
  ['createExportJob', [orpc.exports.list.key()]],
] as const)('只为 %s 的新成功终态失效对应查询', (toolName, queryKeys) => {
  const client = new QueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  invalidateSuccessfulExecution(client, { ...receipt, toolName, executionStatus: 'cancelled' })
  expect(invalidate).not.toHaveBeenCalled()
  invalidateSuccessfulExecution(client, { ...receipt, toolName })
  invalidateSuccessfulExecution(client, { ...receipt, toolName })
  expect(invalidate.mock.calls).toEqual(queryKeys.map((queryKey) => [{ queryKey }]))
})
