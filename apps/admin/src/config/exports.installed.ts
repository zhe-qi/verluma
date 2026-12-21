import type { ListRouteShellConfig } from '@/components/shells/route-shell-manifest'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { Download, FileSpreadsheet, RefreshCw, Upload } from 'lucide-react'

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

const EXPORT_CENTER_TABS: NonNullable<ListRouteShellConfig['segmented']>['tabs'] = [
  { value: 'exports', label: m.exports_tab_exports, permission: 'export:read' },
  { value: 'imports', label: m.exports_tab_imports, permission: 'import:read' },
]

const EXPORTS_TAB_SHELL: ListRouteShellConfig = {
  tableView: 'exports',
  segmented: {
    ariaLabel: m.exports_tablist_label,
    style: 'regular',
    activeValue: 'exports',
    tabs: EXPORT_CENTER_TABS,
  },
  selects: [
    { key: 'jobType', allLabel: m.exports_all_job_types },
    { key: 'status', allLabel: m.exports_all_statuses },
  ],
  actions: [
    {
      key: 'create',
      label: m.exports_create,
      icon: FileSpreadsheet,
      iconClassName: 'size-4',
      permission: 'export:create',
    },
    {
      key: 'refresh',
      icon: RefreshCw,
      iconClassName: 'size-4',
      variant: 'outline',
    },
  ],
  columns: [
    { id: 'jobType', label: m.exports_col_job_type, className: 'min-w-24' },
    { id: 'format', label: m.exports_col_format, className: 'w-24 text-center' },
    { id: 'status', label: m.exports_col_status, className: 'w-24 text-center' },
    { id: 'rowCount', label: m.exports_col_row_count, className: 'w-32 text-end' },
    { id: 'createdAt', label: m.exports_col_created_at, className: 'w-[168px] text-center' },
    { id: 'completedAt', label: m.exports_col_completed_at, className: 'w-[168px] text-center' },
    { id: 'actions', label: m.exports_col_actions, className: 'w-0 text-end' },
  ],
  hasPagination: true,
}

const IMPORTS_TAB_SHELL: ListRouteShellConfig = {
  tableView: 'imports',
  segmented: {
    ariaLabel: m.exports_tablist_label,
    style: 'regular',
    activeValue: 'imports',
    tabs: EXPORT_CENTER_TABS,
  },
  selects: [
    { key: 'jobType', allLabel: m.imports_all_job_types },
    { key: 'status', allLabel: m.imports_all_statuses },
  ],
  actions: [
    {
      key: 'refresh',
      icon: RefreshCw,
      iconClassName: 'size-4',
      variant: 'outline',
    },
  ],
  columns: [
    { id: 'jobType', label: m.imports_col_job_type, className: 'w-40' },
    { id: 'originalFilename', label: m.imports_col_filename, className: 'min-w-48' },
    { id: 'status', label: m.imports_col_status, className: 'w-28 text-center' },
    { id: 'stats', label: m.imports_col_stats, className: 'w-48 text-end' },
    { id: 'errorMessage', label: m.imports_col_error, className: 'w-64' },
    { id: 'createdAt', label: m.imports_col_created_at, className: 'w-[168px] text-center' },
    { id: 'completedAt', label: m.imports_col_completed_at, className: 'w-[168px] text-center' },
    { id: 'actions', label: m.imports_col_actions, className: 'w-0 text-end' },
  ],
  hasPagination: true,
}

export function exportShell(href: string, canReadImports: boolean, canReadExports: boolean) {
  if (!canReadImports && !canReadExports) {
    return undefined
  }
  const tab = new URL(href, 'http://localhost').searchParams.get('tab')
  return resolveTaskCenterTab(
    tab === 'imports' ? tab : undefined,
    canReadImports,
    canReadExports,
  ) === 'imports'
    ? IMPORTS_TAB_SHELL
    : EXPORTS_TAB_SHELL
}

export const batchImportActions = [
  {
    key: 'batch-import',
    label: m.users_batch_import,
    icon: Upload,
    iconClassName: 'size-4',
    variant: 'outline',
    permission: ['import:create', 'user:write'],
    canOverflow: true,
  },
  {
    key: 'export-users',
    label: m.transfer_export_button,
    icon: Download,
    iconClassName: 'size-4',
    variant: 'outline',
    permission: 'export:create',
  },
] satisfies NonNullable<ListRouteShellConfig['actions']>

export function batchImportAction(onClick: () => void) {
  return {
    label: m.users_batch_import(),
    icon: Upload,
    permission: 'import:create' as const,
    onClick,
  }
}

export {
  UserExportButton,
  UserTransferDialogs,
} from '@/features/system/exports/user-transfer-dialogs'
export { subscribeJobEvents } from '@/features/system/exports/sse'
export const exportListKeys = () => [orpc.exports.list.key()]

export async function downloadExport(id: string) {
  const result = await orpcClient.exports.presignDownload({ id })
  window.open(result.downloadUrl, '_blank', 'noopener,noreferrer')
}
// module:approvals
export { ExportApprovalPicker } from '@/features/system/exports/approval-picker'
// endmodule
