import type { ListRouteShellConfig } from '@/components/shells/route-shell-manifest'
import { m } from '@/paraglide/messages.js'
import { FlaskConical, Plus } from 'lucide-react'

export const approvalListShells = {
  '/_authenticated/approval-flow': {
    tableView: 'approval-definitions',
    responsiveToolbar: true,
    search: { placeholder: m.approvals_search_definitions },
    actions: [
      {
        key: 'example',
        label: m.approvals_workflow_example,
        icon: FlaskConical,
        canOverflow: true,
        permission: 'approval:design',
      },
      {
        key: 'create',
        label: m.approvals_new_definition,
        icon: Plus,
        permission: 'approval:design',
      },
    ],
    columns: [
      { id: 'name', label: m.approvals_workflow_name, className: 'min-w-48' },
      { id: 'key', label: m.approvals_workflow_key, className: 'min-w-36' },
      { id: 'businessType', label: m.approvals_business_type, className: 'min-w-32' },
      {
        id: 'publishedVersion',
        label: m.approvals_workflow_versions,
        className: 'w-28 text-center',
      },
      { id: 'isActive', label: m.approvals_col_status, className: 'w-28 text-center' },
      { id: 'updatedAt', label: m.approvals_col_updated_at, className: 'w-[168px] text-center' },
      {
        id: 'actions',
        label: m.approvals_col_actions,
        className: 'w-0 text-end',
        permission: 'approval:design',
      },
    ],
    hasPagination: true,
  },
  '/_authenticated/approvals': {
    tableView: 'approval-instances',
    responsiveToolbar: true,
    search: { placeholder: m.approvals_search },
    selects: [{ key: 'status', allLabel: m.approvals_all_statuses }],
    actions: [{ key: 'start', label: m.approvals_start, icon: Plus, permission: 'approval:start' }],
    columns: [
      { id: 'summary', label: m.approvals_col_summary, className: 'min-w-48' },
      { id: 'definitionName', label: m.approvals_workflow_name, className: 'min-w-36' },
      { id: 'businessType', label: m.approvals_business_type, className: 'min-w-32' },
      { id: 'status', label: m.approvals_col_status, className: 'w-28 text-center' },
      { id: 'createdAt', label: m.approvals_col_started_at, className: 'w-[168px] text-center' },
      { id: 'actions', label: m.approvals_col_actions, className: 'w-0 text-end' },
    ],
    hasPagination: true,
  },
} satisfies Record<string, ListRouteShellConfig>
