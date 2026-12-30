import { exportListKeys } from '@/app/modules/exports.gen'
import { invalidateDictItems } from '@/lib/dict-query'
import { orpc, orpcClient } from '@/lib/orpc'
import { invalidateSystemParams } from '@/lib/startup-config'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { z } from 'zod'

import {
  AiApprovalStatusSchema,
  AiToolExecutionStatusSchema,
  UuidSchema,
  type AiToolCard,
} from '@verluma/contract'
import { isPermission } from '@verluma/contract/permissions'

export type ApprovalCard = Extract<AiToolCard, { visibility: 'current' }>
export type ApprovalTrigger = 'approve-tool' | 'reject-tool'

export const executionReceiptSchema = z.object({
  conversationId: UuidSchema,
  executionId: UuidSchema,
  toolName: z.string(),
  approvalStatus: AiApprovalStatusSchema,
  executionStatus: AiToolExecutionStatusSchema,
  resultSummary: z.json(),
})
export type ExecutionReceipt = z.infer<typeof executionReceiptSchema>

const toolInvalidators = {
  setUserStatus: (client) => void client.invalidateQueries({ queryKey: orpc.users.list.key() }),
  createNoticeDraft: (client) =>
    void client.invalidateQueries({ queryKey: orpc.notices.list.key() }),
  upsertDictItem: invalidateDictItems,
  updateSystemParam: invalidateSystemParams,
  createExportJob: (client) =>
    exportListKeys().forEach((queryKey) => void client.invalidateQueries({ queryKey })),
} satisfies Record<string, (client: QueryClient) => void>

const APPROVAL_PERMISSIONS: Record<keyof typeof toolInvalidators, string> = {
  setUserStatus: 'user:write',
  createNoticeDraft: 'notice:write',
  upsertDictItem: 'dict:write',
  updateSystemParam: 'param:write',
  createExportJob: 'export:create',
}

export function getApprovalPermission(toolName: string) {
  const permission = Object.hasOwn(APPROVAL_PERMISSIONS, toolName)
    ? APPROVAL_PERMISSIONS[toolName as keyof typeof APPROVAL_PERMISSIONS]
    : undefined
  return permission && isPermission(permission) ? permission : undefined
}

export function isPendingApproval(card: ApprovalCard) {
  return card.approvalStatus === 'pending' && card.executionStatus === 'pending'
}

export function canDecideApproval(card: ApprovalCard, now: number) {
  return Boolean(
    card.riskTier === 'write' &&
    card.conversationId &&
    isPendingApproval(card) &&
    card.expiresAt &&
    Date.parse(card.expiresAt) > now,
  )
}

export function applyExecutionReceipt(card: ApprovalCard, receipt: ExecutionReceipt | undefined) {
  if (
    !receipt ||
    receipt.executionId !== card.executionId ||
    receipt.conversationId !== card.conversationId ||
    receipt.toolName !== card.toolName ||
    !isPendingApproval(card)
  ) {
    return card
  }
  return {
    ...card,
    approvalStatus: receipt.approvalStatus,
    executionStatus: receipt.executionStatus,
    result: receipt.resultSummary,
  }
}

const invalidatedExecutions = new WeakMap<QueryClient, Set<string>>()

export function invalidateSuccessfulExecution(
  queryClient: QueryClient,
  {
    executionId,
    toolName,
    executionStatus,
  }: Pick<ExecutionReceipt, 'executionId' | 'toolName' | 'executionStatus'>,
) {
  if (executionStatus !== 'succeeded' || !Object.hasOwn(toolInvalidators, toolName)) {
    return
  }
  const seen = invalidatedExecutions.get(queryClient) ?? new Set<string>()
  if (seen.has(executionId)) {
    return
  }
  seen.add(executionId)
  invalidatedExecutions.set(queryClient, seen)
  toolInvalidators[toolName as keyof typeof toolInvalidators](queryClient)
}

type ConversationDetail = Awaited<ReturnType<typeof orpcClient.ai.getConversation>>
type MessagePage = Awaited<ReturnType<typeof orpcClient.ai.listMessages>>
const noApprovalIds: readonly string[] = []

export function useApprovalOutcomes(
  id: string | null,
  detail: ConversationDetail | undefined,
  history: { pages: MessagePage[] } | undefined,
) {
  const queryClient = useQueryClient()
  const observedIds = useAiAssistantStore((state) =>
    id ? (state.observedApprovals[id] ?? noApprovalIds) : noApprovalIds,
  )
  const pending = (detail?.pendingApprovals ?? []).flatMap((card) =>
    card.visibility === 'current' && isPendingApproval(card) ? [card.executionId] : [],
  )
  // 消息已按当前权限复核。只补查未加载到的执行单或尚未结束的操作。
  const settledCards = history?.pages.flatMap(({ items }) =>
    items.flatMap(({ toolCards }) =>
      toolCards.filter(
        (card): card is ApprovalCard =>
          card.visibility === 'current' &&
          card.riskTier === 'write' &&
          card.conversationId === id &&
          card.executionStatus !== 'pending' &&
          card.executionStatus !== 'running',
      ),
    ),
  )
  const pendingIds = new Set(pending)
  const settledIds = new Set(settledCards?.map((card) => card.executionId))
  const missingIds = observedIds.filter(
    (executionId) => !pendingIds.has(executionId) && !settledIds.has(executionId),
  )
  const outcomes = useQuery({
    queryKey: ['ai-approval-outcomes', id, missingIds] as const,
    enabled: detail !== undefined && missingIds.length > 0,
    staleTime: 0,
    queryFn: async ({ queryKey: [, conversationId, missing], signal }) => {
      if (!conversationId) {
        return []
      }
      const batchSize = 50
      const results = await Promise.all(
        Array.from({ length: Math.ceil(missing.length / batchSize) }, (_, index) =>
          orpcClient.ai.getConversation(
            {
              id: conversationId,
              approvalExecutionIds: missing.slice(index * batchSize, (index + 1) * batchSize),
            },
            { signal },
          ),
        ),
      )
      return results.flatMap((result) => result.approvalOutcomes)
    },
    refetchInterval: (query) =>
      query.state.data?.some(({ executionStatus }) => executionStatus === 'running')
        ? 2_000
        : false,
  })

  useEffect(() => {
    if (!id || !detail || !settledCards) {
      return
    }
    for (const card of settledCards) {
      invalidateSuccessfulExecution(queryClient, card)
    }
    const settled = new Set(settledIds)
    if (outcomes.isSuccess && outcomes.fetchStatus === 'idle') {
      for (const outcome of outcomes.data) {
        invalidateSuccessfulExecution(queryClient, outcome)
        if (outcome.executionStatus !== 'running' && outcome.executionStatus !== 'pending') {
          settled.add(outcome.executionId)
        }
      }
    }
    useAiAssistantStore.getState().observeApprovals(id, pending, settled)
  }, [
    id,
    detail,
    settledCards,
    settledIds,
    queryClient,
    outcomes.data,
    outcomes.fetchStatus,
    outcomes.isSuccess,
    pending,
  ])
}
