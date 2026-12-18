import type { AuthzSubject } from '@/components/can'
import type { DictRunPage } from '@/features/system/dicts/dict-run-page'
import type { SelectionPage } from '@/features/system/users/selection-page'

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
export function useAiPageSelection(_path: string, _ids: readonly string[], _page?: SelectionPage) {
  return false
}
export function useDictRun(_page: DictRunPage) {
  return { control: null, finishDraft: (_id?: string) => {} }
}
export const ProposalHint = (_props: { id: string }) => null
