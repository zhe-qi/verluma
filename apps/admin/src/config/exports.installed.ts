import type { ListRouteShellConfig } from '@/components/shells/route-shell-manifest'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import type { NavigateFn } from '@tanstack/react-router'
import { FileDown, FileSpreadsheet, RefreshCw, Upload } from 'lucide-react'

const EXPORT_CENTER_TABS: NonNullable<ListRouteShellConfig['segmented']>['tabs'] = [
  { value: 'exports', label: m.exports_tab_exports },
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
      key: 'download-xlsx',
      label: m.imports_download_xlsx,
      icon: FileDown,
      iconClassName: 'size-4',
      variant: 'outline',
      permission: 'import:create',
    },
    {
      key: 'download-csv',
      label: m.imports_download_csv,
      icon: FileDown,
      iconClassName: 'size-4',
      variant: 'outline',
      permission: 'import:create',
    },
    {
      key: 'create',
      label: m.imports_create,
      icon: Upload,
      iconClassName: 'size-4',
      permission: 'import:create',
    },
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

export function exportShell(href: string, canReadImports: boolean) {
  const queryIndex = href.indexOf('?')
  if (queryIndex !== -1 && canReadImports) {
    const tab = new URLSearchParams(href.slice(queryIndex + 1)).get('tab')
    if (tab === 'imports') {
      return IMPORTS_TAB_SHELL
    }
  }
  return EXPORTS_TAB_SHELL
}
export const batchImportActions = [
  {
    key: 'batch-import',
    label: m.users_batch_import,
    icon: Upload,
    iconClassName: 'size-4',
    variant: 'outline',
    permission: 'import:create',
    canOverflow: true,
  },
] satisfies NonNullable<ListRouteShellConfig['actions']>

export function batchImportAction(navigate: NavigateFn) {
  return {
    label: m.users_batch_import(),
    icon: Upload,
    permission: 'import:create' as const,
    onClick: () => void navigate({ to: '/system/exports', search: { tab: 'imports' } }),
  }
}

export { subscribeJobEvents } from '@/features/system/exports/sse'
export const exportListKeys = () => [orpc.exports.list.key()]
