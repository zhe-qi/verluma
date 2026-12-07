import type { QueryClient } from '@tanstack/react-query'
import type { NavigateFn } from '@tanstack/react-router'

export function exportShell(_href: string, _canReadImports: boolean) {
  return undefined
}
export const batchImportActions = []

export function batchImportAction(_navigate: NavigateFn) {
  return undefined
}

export function subscribeJobEvents(_source: EventTarget, _client: QueryClient) {
  return () => {}
}
export const exportListKeys = (): readonly (readonly unknown[])[] => []
