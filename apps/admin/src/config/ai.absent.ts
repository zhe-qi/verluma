import type { AuthzSubject } from '@/components/can'

export const installed: boolean = false

export const AiAssistantDrawer = () => null
export const AiAuditSource = (_props: { auditLogId: string }) => null
export type AiReasoningEffort = never
export function getAiCommands(
  _user: AuthzSubject | null,
  _pathname: string,
): {
  id: string
  pathname: string
  mode: 'submit' | 'prefill'
  label: () => string
  text?: () => string
  followUp?: () => string
}[] {
  return []
}
export function useAiListSearch(
  _path: string,
  _apply: (keyword: string | undefined, status: 'active' | 'disabled' | undefined) => void,
  _filters: Readonly<Record<string, string | undefined>>,
) {}
export function useAiPageSelection(_path: string, _ids: readonly string[]) {}
