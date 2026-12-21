import type { UserTransferDialogsProps } from '@/features/system/users/transfer-types'
import type { QueryClient } from '@tanstack/react-query'

import type { Permission } from '@verluma/contract/permissions'

export function exportShell(_href: string, _canReadImports: boolean, _canReadExports: boolean) {
  return undefined
}
export const batchImportActions = []
export const taskCenterPermissions: readonly Permission[] = []

export function UserExportButton(_props: { onClick: () => void }) {
  return null
}

export function UserTransferDialogs(_props: UserTransferDialogsProps) {
  return null
}

export function batchImportAction(_onClick: () => void) {
  return undefined
}

export function subscribeJobEvents(
  _source: EventTarget,
  _client: QueryClient,
  _showToast?: (kind: 'import' | 'export') => boolean,
) {
  return () => {}
}
export const exportListKeys = (): readonly (readonly unknown[])[] => []

export function downloadExport(_id: string): Promise<void> {
  return Promise.reject(new Error('未安装导出模块'))
}

export function ExportApprovalPicker(_props: {
  value: string
  onChange: (id: string) => void
  disabled: boolean
}) {
  return null
}
