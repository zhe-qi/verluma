import type { NavLink } from '@/components/layout/types'
import type { QueryClient, QueryKey } from '@tanstack/react-query'
import type { ElementType } from 'react'

export function getApprovalTabRoute(_pathname: string):
  | {
      parentPath: string
      title: () => string
      routeId: string
      icon?: ElementType
    }
  | undefined {
  return undefined
}

export const approvalsInstalled: boolean = false
export const approvalNotificationTabLabel = () => ''
export const approvalPermissionMessages = {}
export const approvalNavItems = (): NavLink[] => []

export function ApprovalEditorRouteFallback(_props: { example?: boolean }) {
  return null
}

export function ApprovalNotificationPanel(_props: { active: boolean; onNavigate: () => void }) {
  return null
}

export function useApprovalCounts(_enabled: boolean): {
  data?: { unread: number; pending: number }
} {
  return {}
}

export function subscribeApprovalEvents(
  _source: EventTarget,
  _refresh: (...keys: QueryKey[]) => void,
) {
  return () => {}
}

export function refreshApprovalEvents(_client: QueryClient) {}

export function submitBusinessApproval(
  _client: QueryClient,
  _businessType: string,
  _businessId: string,
): Promise<void> {
  return Promise.reject(new Error('未安装审批模块'))
}
