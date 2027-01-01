import type { AuthzSubject } from '@/components/can'
import type { DictRunPage } from '@/features/system/dicts/dict-run-page'
import type { SelectionPage } from '@/features/system/users/selection-page'
import type { QueryClient } from '@tanstack/react-query'

import type { AiCreateForm, AiFormPage, SavedForm } from '../../config/ai-form'
import type { AiListSearchProps } from '../../config/ai-search'

export const installed: boolean = false

export const AiAssistantDrawer = () => null
export const AiAssistantHome = () => null
export const useAiWorkbenchPreview = () => null
export function clearAiQueries(_client: QueryClient) {}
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
  _query?: AiListSearchProps['query'],
  _blocked?: boolean,
) {}
export function useAiPageSelection(_path: string, _ids: readonly string[], _page?: SelectionPage) {
  return false
}
export function useDisableSelection(_ids: readonly string[], _blocked: boolean) {
  return { control: null, submitting: false }
}
export function useAiFormRun(_path: string, _page: AiFormPage) {
  return { finish: (_saved?: SavedForm) => {} }
}
export function useDictRun(_page: DictRunPage) {
  return {
    control: null,
    finishDraft: (_id?: string) => {},
    beginSave: (_code: string) => undefined,
    failSave: (_error: unknown) => {},
    notice: null,
    lockCode: false,
  }
}
export const ProposalHint = (_props: { id: string }) => null

export const AiListSearch = (_props: AiListSearchProps) => null

export function getAiCreateForm(_pathname: string): AiCreateForm | undefined {
  return undefined
}
