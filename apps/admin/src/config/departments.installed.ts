import type { ListRouteShellConfig } from '@/components/shells/route-shell-manifest'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Plus } from 'lucide-react'

export const installed: boolean = true

export const shells = {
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
} satisfies Record<string, ListRouteShellConfig>

export function useDepartmentOptions(keyword: string | undefined, enabled = true, limit?: number) {
  return useQuery({
    ...orpc.departments.list.queryOptions({ input: { status: 'active', keyword, limit } }),
    enabled,
    placeholderData: keepPreviousData,
  })
}
