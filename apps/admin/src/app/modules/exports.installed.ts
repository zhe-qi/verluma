import { useTransferFormats } from '@/features/system/exports/transfer-formats'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import type { QueryClient } from '@tanstack/react-query'
import { Upload } from 'lucide-react'
import { lazy } from 'react'

import type { Permission } from '@verluma/contract/permissions'

export const taskCenterPermissions: readonly Permission[] = ['export:read', 'import:read']

export type CenterTabKey = 'exports' | 'imports'

export function resolveTaskCenterTab(
  requested: CenterTabKey | undefined,
  canReadImports: boolean,
  canReadExports: boolean,
): CenterTabKey {
  return canReadImports && (requested === 'imports' || !canReadExports) ? 'imports' : 'exports'
}

export function useImportDisabledReason() {
  return useTransferFormats('imports').reason
}

export function batchImportAction(onClick: () => void, disabledReason?: string) {
  return {
    label: m.users_batch_import(),
    disabledReason,
    icon: Upload,
    permission: 'import:create' as const,
    onClick,
  }
}

export { UserExportButton } from '@/features/system/exports/user-export-button'
export const UserTransferDialogs = lazy(async () => ({
  default: (await import('@/features/system/exports/user-transfer-dialogs')).UserTransferDialogs,
}))
export { subscribeJobEvents } from '@/features/system/exports/sse'
export const exportListKeys = () => [orpc.exports.list.key()]

export function refreshJobEvents(client: QueryClient) {
  void client.invalidateQueries({ queryKey: orpc.exports.key() })
  void client.invalidateQueries({ queryKey: orpc.imports.key() })
}

export async function downloadExport(id: string) {
  const result = await orpcClient.exports.presignDownload({ id })
  window.open(result.downloadUrl, '_blank', 'noopener,noreferrer')
}
