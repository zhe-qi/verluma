import { orpc, orpcClient } from '@/lib/orpc'
import { useQuery, type QueryClient, type QueryKey } from '@tanstack/react-query'

import type { ApprovalDefinition } from '@verluma/contract'

export function cacheApprovalActivation(queryClient: QueryClient, definition: ApprovalDefinition) {
  if (definition.isActive) {
    // 同一业务原先启用的流程也会变更，避免重新打开时读到旧的启用状态。
    queryClient.removeQueries({ queryKey: orpc.approvals.getDefinition.key(), type: 'inactive' })
  }
  queryClient.setQueryData(
    orpc.approvals.getDefinition.queryKey({ input: { id: definition.id } }),
    definition,
  )
  void queryClient.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
  void queryClient.invalidateQueries({ queryKey: orpc.notices.list.key() })
}

export const APPROVAL_PAGE_SIZE = 20

export function nextApprovalCursor(page: { hasMore: boolean; nextCursor: string | null }) {
  return page.hasMore ? (page.nextCursor ?? undefined) : undefined
}

export function useApprovalCounts(enabled: boolean) {
  return useQuery({ ...orpc.approvals.counts.queryOptions({ input: {} }), enabled })
}

function approvalInstanceKeys() {
  return [orpc.approvals.list.key(), orpc.approvals.detail.key(), orpc.approvals.counts.key()]
}

export function invalidateApprovalInstances(queryClient: QueryClient) {
  for (const queryKey of approvalInstanceKeys()) {
    void queryClient.invalidateQueries({ queryKey })
  }
}

export function invalidateApprovalNotifications(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: orpc.approvals.listNotifications.key() })
  void queryClient.invalidateQueries({ queryKey: orpc.approvals.counts.key() })
}

export function subscribeApprovalEvents(
  source: EventTarget,
  refresh: (...keys: QueryKey[]) => void,
) {
  const onChange = () => refresh(...approvalInstanceKeys(), orpc.approvals.listNotifications.key())
  source.addEventListener('approval.changed', onChange)
  return () => source.removeEventListener('approval.changed', onChange)
}

export async function submitBusinessApproval(
  client: QueryClient,
  businessType: string,
  businessId: string,
) {
  await orpcClient.approvals.start({ businessType, businessId })
  invalidateApprovalInstances(client)
}
