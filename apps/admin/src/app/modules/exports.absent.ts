import type { UserTransferDialogsProps } from '@/features/system/users/transfer-types'
import type { QueryClient, QueryKey } from '@tanstack/react-query'

import type { Permission } from '@verluma/contract/permissions'

export const taskCenterPermissions: readonly Permission[] = []

// 轻量模式仍会加载已安装模块的路由定义，权限检查会阻止进入任务中心。
export function resolveTaskCenterTab(): never {
  throw new Error('轻量模式不支持文件任务，请使用 pnpm dev')
}

export function UserExportButton(_props: { onClick: () => void }) {
  return null
}

export function UserTransferDialogs(_props: UserTransferDialogsProps) {
  return null
}

export function useImportDisabledReason() {
  return undefined
}

export function batchImportAction(_onClick: () => void, _disabledReason?: string) {
  return undefined
}

export function subscribeJobEvents(
  _source: EventTarget,
  _refresh: (...keys: QueryKey[]) => void,
  _showToast?: (kind: 'import' | 'export') => boolean,
) {
  return () => {}
}
export const exportListKeys = (): readonly (readonly unknown[])[] => []

export function refreshJobEvents(_client: QueryClient) {}

export function downloadExport(_id: string): Promise<void> {
  return Promise.reject(new Error('未安装导出模块'))
}
