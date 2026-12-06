import { type AuthenticatedRouteId } from '@/lib/route-chunks'
import { type ListTableView } from '@/lib/table-display'
import { m } from '@/paraglide/messages.js'
import {
  FileDown,
  FileSpreadsheet,
  type LucideIcon,
  Plus,
  RefreshCw,
  ShieldCheck,
  Upload,
} from 'lucide-react'

import { type Permission } from '@verluma/contract/permissions'

interface RouteShellAction {
  readonly key: string
  readonly label?: () => string
  readonly ariaLabel?: () => string
  readonly icon: LucideIcon
  readonly iconClassName?: string
  readonly variant?: 'default' | 'outline'
  readonly size?: 'default' | 'sm' | 'icon'
  readonly permission?: Permission
  readonly canOverflow?: boolean
}

interface RouteShellFilterSelect {
  readonly key: string
  readonly allLabel: () => string
  readonly className?: string
}

interface RouteShellSegmentedTab {
  readonly value: string
  readonly label: () => string
  readonly permission?: Permission
}

interface RouteShellSegmentedControl {
  readonly ariaLabel: () => string
  readonly style: 'compact' | 'regular'
  readonly activeValue: string
  readonly tabs: readonly RouteShellSegmentedTab[]
}

interface RouteShellColumn {
  readonly id: string
  readonly kind?: 'checkbox' | 'text'
  readonly label?: () => string
  readonly className?: string
  readonly permission?: Permission
}

export interface ListRouteShellConfig {
  readonly tableView: ListTableView
  readonly responsiveToolbar?: boolean
  readonly segmented?: RouteShellSegmentedControl
  readonly search?: {
    readonly placeholder: () => string
    readonly className?: string
  }
  readonly selects?: readonly RouteShellFilterSelect[]
  readonly hasFilterPanel?: boolean
  readonly actions?: readonly RouteShellAction[]
  readonly columns: readonly RouteShellColumn[]
  readonly hasPagination: boolean
}

const AUDIT_TABS: readonly RouteShellSegmentedTab[] = [
  { value: 'operations', label: m.audit_logs_tab_operations },
  { value: 'login', label: m.audit_logs_tab_login },
]

const EXPORT_CENTER_TABS: readonly RouteShellSegmentedTab[] = [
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
      size: 'icon',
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
      size: 'icon',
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

/**
 * 列表页静态外壳配置：与真实页面的工具栏、筛选、权限按钮、表头列宽和分页开关对齐，
 * 在页面 JS chunk 尚未就绪时直接绘制真实表格页面壳子，避免灰块骨架与高度跳变。
 */
const LIST_ROUTE_SHELLS: Partial<Record<AuthenticatedRouteId, ListRouteShellConfig>> = {
  '/_authenticated/system/users': {
    tableView: 'users',
    responsiveToolbar: true,
    search: { placeholder: m.users_search_placeholder },
    hasFilterPanel: true,
    actions: [
      // #region template:import-export
      {
        key: 'batch-import',
        label: m.users_batch_import,
        icon: Upload,
        iconClassName: 'size-4',
        variant: 'outline',
        permission: 'import:create',
        canOverflow: true,
      },
      // #endregion template:import-export
      {
        key: 'create',
        label: m.users_create,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'user:write',
      },
    ],
    columns: [
      {
        id: 'select',
        kind: 'checkbox',
        label: m.users_select_all,
        className: 'w-10 text-center',
        permission: 'user:write',
      },
      { id: 'name', label: m.users_col_identity, className: 'min-w-56' },
      { id: 'departmentName', label: m.users_department_label, className: 'w-40' },
      { id: 'roleCodes', label: m.users_col_roles, className: 'w-44 text-center' },
      { id: 'status', label: m.users_col_status, className: 'w-24 text-center' },
      { id: 'createdAt', label: m.users_col_created, className: 'w-[168px] text-center' },
      { id: 'actions', label: m.users_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/roles': {
    tableView: 'roles',
    search: { placeholder: m.roles_search_placeholder },
    actions: [
      {
        key: 'create',
        label: m.roles_create,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'role:write',
      },
    ],
    columns: [
      { id: 'code', label: m.roles_col_code, className: 'w-44' },
      { id: 'name', label: m.roles_col_name, className: 'min-w-32' },
      { id: 'dataScope', label: m.roles_col_scope, className: 'w-64 text-center' },
      { id: 'permissions', label: m.roles_col_permission_count, className: 'w-24 text-end' },
      { id: 'status', label: m.roles_col_status, className: 'w-24 text-center' },
      { id: 'actions', label: m.roles_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/departments': {
    tableView: 'departments',
    search: { placeholder: m.departments_search_placeholder },
    actions: [
      {
        key: 'create',
        label: m.departments_create,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'department:write',
      },
    ],
    columns: [
      { id: 'name', label: m.departments_col_name, className: 'min-w-56' },
      { id: 'code', label: m.departments_col_code, className: 'w-48' },
      { id: 'sortOrder', label: m.departments_col_sort, className: 'w-20 text-end' },
      { id: 'status', label: m.departments_col_status, className: 'w-24 text-center' },
      { id: 'leaderUserName', label: m.departments_col_leader, className: 'w-40' },
      { id: 'actions', label: m.departments_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: false,
  },

  '/_authenticated/system/dicts': {
    tableView: 'dicts',
    search: { placeholder: m.dicts_search_placeholder },
    actions: [
      {
        key: 'create',
        label: m.dicts_create,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'dict:write',
      },
    ],
    columns: [
      { id: 'code', label: m.dicts_col_code, className: 'w-48' },
      { id: 'name', label: m.dicts_col_name, className: 'min-w-40' },
      { id: 'isPublic', label: m.dicts_col_visibility, className: 'w-24 text-center' },
      { id: 'status', label: m.dicts_col_status, className: 'w-24 text-center' },
      { id: 'sortOrder', label: m.dicts_col_sort, className: 'w-20 text-end' },
      { id: 'actions', label: m.dicts_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/params': {
    tableView: 'params',
    search: { placeholder: m.params_search_placeholder },
    actions: [
      {
        key: 'create',
        label: m.params_create,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'param:write',
      },
    ],
    columns: [
      { id: 'key', label: m.params_col_key, className: 'w-60' },
      { id: 'name', label: m.params_col_name, className: 'min-w-48' },
      { id: 'value', label: m.params_col_value, className: 'w-64' },
      { id: 'valueType', label: m.params_col_type, className: 'w-24 text-center' },
      { id: 'isReadonly', label: m.params_col_attr, className: 'w-40 text-center' },
      { id: 'actions', label: m.params_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/resources': {
    tableView: 'resources',
    search: { placeholder: m.resources_search_placeholder },
    actions: [
      {
        key: 'upload',
        label: m.resources_upload,
        icon: Upload,
        iconClassName: 'size-4',
        permission: 'resource:write',
      },
    ],
    columns: [
      { id: 'originalName', label: m.resources_col_filename, className: 'min-w-48' },
      { id: 'mimeType', label: m.resources_col_mime, className: 'w-56' },
      { id: 'sizeBytes', label: m.resources_col_size, className: 'w-32 text-end' },
      { id: 'status', label: m.resources_col_status, className: 'w-28 text-center' },
      { id: 'actions', label: m.resources_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/sessions': {
    tableView: 'sessions',
    actions: [
      {
        key: 'refresh',
        label: m.sessions_refresh,
        icon: RefreshCw,
        iconClassName: 'size-3.5',
        variant: 'outline',
        size: 'sm',
      },
    ],
    columns: [
      { id: 'userName', label: m.sessions_col_user, className: 'min-w-48' },
      { id: 'ipAddress', label: m.sessions_col_ip, className: 'w-36' },
      { id: 'userAgent', label: m.sessions_col_device, className: 'w-64' },
      { id: 'expiresAt', label: m.sessions_col_expires_at, className: 'w-[168px] text-center' },
      { id: 'actions', label: m.sessions_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/audit-logs': {
    tableView: 'audit-operations',
    segmented: {
      ariaLabel: m.audit_logs_tab_aria,
      style: 'compact',
      activeValue: 'operations',
      tabs: AUDIT_TABS,
    },
    search: { placeholder: m.audit_logs_search_placeholder },
    columns: [
      { id: 'createdAt', label: m.audit_logs_col_operated_at, className: 'w-[168px] text-center' },
      { id: 'actorName', label: m.audit_logs_col_actor, className: 'w-40' },
      { id: 'action', label: m.audit_logs_col_action, className: 'w-32 text-center' },
      { id: 'resourceType', label: m.audit_logs_col_resource_type, className: 'w-40' },
      { id: 'traceId', label: m.audit_logs_col_trace_id, className: 'min-w-56' },
      { id: 'actions', label: m.audit_logs_col_snapshot, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/exports': EXPORTS_TAB_SHELL,

  '/_authenticated/system/notices': {
    tableView: 'notices',
    search: { placeholder: m.notices_search_placeholder },
    selects: [
      { key: 'noticeType', allLabel: m.notices_all_types },
      { key: 'status', allLabel: m.notices_all_statuses },
    ],
    actions: [
      {
        key: 'create',
        label: m.notices_new,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'notice:write',
      },
    ],
    columns: [
      { id: 'title', label: m.notices_col_title, className: 'min-w-56' },
      { id: 'noticeType', label: m.notices_col_type, className: 'w-28 text-center' },
      { id: 'status', label: m.notices_col_status, className: 'w-28 text-center' },
      { id: 'targetScope', label: m.notices_col_target_scope, className: 'w-40 text-center' },
      { id: 'readCount', label: m.notices_col_read_count, className: 'w-24 text-end' },
      { id: 'publishedAt', label: m.notices_col_published_at, className: 'w-[168px] text-center' },
      { id: 'actions', label: m.notices_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/system/webhooks': {
    tableView: 'webhooks',
    search: { placeholder: m.webhooks_search_placeholder, className: 'sm:w-96' },
    selects: [
      { key: 'status', allLabel: m.webhooks_all_statuses },
      { key: 'provider', allLabel: m.webhooks_all_providers },
    ],
    actions: [
      {
        key: 'refresh',
        label: m.webhooks_refresh,
        icon: RefreshCw,
        iconClassName: 'size-3.5',
        variant: 'outline',
        size: 'sm',
      },
      {
        key: 'reconcile',
        label: m.webhooks_reconcile,
        icon: ShieldCheck,
        iconClassName: 'size-3.5',
        size: 'sm',
        permission: 'ops:write',
      },
    ],
    columns: [
      { id: 'provider', label: m.webhooks_col_provider, className: 'w-28 text-center' },
      { id: 'merchantAccount', label: m.webhooks_col_merchant, className: 'w-44' },
      { id: 'eventId', label: m.webhooks_col_event_id, className: 'w-56' },
      { id: 'status', label: m.webhooks_col_status, className: 'w-24 text-center' },
      { id: 'attempts', label: m.webhooks_col_attempts, className: 'w-24 text-end' },
      { id: 'lastError', label: m.webhooks_col_last_error, className: 'w-64' },
      { id: 'receivedAt', label: m.webhooks_col_received_at, className: 'w-[168px] text-center' },
      { id: 'processedAt', label: m.webhooks_col_processed_at, className: 'w-[168px] text-center' },
      { id: 'actions', label: m.webhooks_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },

  '/_authenticated/example': {
    tableView: 'example',
    search: { placeholder: m.example_search },
    actions: [
      {
        key: 'create',
        label: m.example_create,
        icon: Plus,
        iconClassName: 'size-4',
        permission: 'dict:write',
      },
    ],
    columns: [
      { id: 'code', label: m.example_code, className: 'w-48' },
      { id: 'name', label: m.example_name, className: 'min-w-40' },
      { id: 'status', label: m.example_status, className: 'w-24 text-center' },
      { id: 'sortOrder', label: m.example_sort, className: 'w-20 text-end' },
      { id: 'actions', label: m.example_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },
}

/**
 * 解析路由对应的列表壳配置：
 * - 导入导出中心支持 `/system/exports?tab=imports` 直达，拥有 `import:read` 权限时直接呈现导入表壳。
 */
export function resolveListRouteShell(
  routeId: string,
  href: string,
  canReadImports: boolean,
): ListRouteShellConfig | undefined {
  if (routeId === '/_authenticated/system/exports') {
    const queryIndex = href.indexOf('?')
    if (queryIndex !== -1 && canReadImports) {
      const tab = new URLSearchParams(href.slice(queryIndex + 1)).get('tab')
      if (tab === 'imports') {
        return IMPORTS_TAB_SHELL
      }
    }
    return EXPORTS_TAB_SHELL
  }
  return LIST_ROUTE_SHELLS[routeId as AuthenticatedRouteId]
}
