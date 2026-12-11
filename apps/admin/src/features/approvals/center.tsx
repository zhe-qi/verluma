import { Can, evaluateUserPermission } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { Main } from '@/components/layout/main'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { useKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import type { AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useQuery } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { Eye, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { ApprovalDetailDrawer } from './detail'
import {
  approvalBusinessLabel,
  statusLabels,
  statusTones,
  type ApprovalSummary,
} from './presentation'
import { StartApprovalDialog } from './start-dialog'

const route = getRouteApi('/_authenticated/approvals')
const filterStatuses = ['pending', 'approved', 'rejected'] as const

function InstanceTable({
  actions,
  listState,
  onSelect,
}: {
  actions: ReactNode
  listState: ReturnType<typeof useKeywordPagination>
  onSelect: (id: string) => void
}) {
  const { status } = route.useSearch()
  const navigate = route.useNavigate()
  const { keyword, changeKeyword, listPagination } = listState
  const query = useQuery(
    orpc.approvals.list.queryOptions({
      input: {
        status,
        keyword: keyword.trim() || undefined,
        page: listPagination.page,
        pageSize: listPagination.pageSize,
      },
    }),
  )
  const columns: AdminColumnDef<ApprovalSummary>[] = [
    {
      accessorKey: 'summary',
      header: m.approvals_col_summary(),
      meta: { className: 'min-w-48' },
      cell: ({ row }) => (
        <button
          type="button"
          className="text-start font-medium hover:underline"
          onClick={() => onSelect(row.original.id)}
        >
          {row.original.summary || row.original.definitionName}
        </button>
      ),
    },
    {
      accessorKey: 'definitionName',
      header: m.approvals_workflow_name(),
      meta: { className: 'min-w-36' },
    },
    {
      accessorKey: 'businessType',
      header: m.approvals_business_type(),
      meta: { className: 'min-w-32' },
      cell: ({ row }) => approvalBusinessLabel(row.original.businessType),
    },
    {
      accessorKey: 'status',
      header: m.approvals_col_status(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => (
        <StatusBadge tone={statusTones[row.original.status]}>
          {statusLabels[row.original.status]()}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'createdAt',
      header: m.approvals_col_started_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time
          dateTime={row.original.createdAt}
          className="text-muted-foreground text-xs tabular-nums"
        >
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: m.approvals_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.approvals_view_details()}
            icon={Eye}
            onClick={() => onSelect(row.original.id)}
          />
        </RowActions>
      ),
    },
  ]
  const items = query.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('approval-instances', {
    data: items,
    columns,
    getRowId: (row) => row.id,
  })
  return (
    <ListPageShell
      tableDisplay={display}
      actions={actions}
      responsiveToolbar={{
        search: (
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.approvals_search()}
          />
        ),
        inlineFilters: (
          <ListFilterSelect
            value={status}
            options={filterStatuses.map((value) => ({ value, label: statusLabels[value]() }))}
            allLabel={m.approvals_all_statuses()}
            onValueChange={(nextStatus) => {
              listPagination.resetPage()
              void navigate({
                search: (current) => ({ ...current, status: nextStatus }),
                replace: true,
              })
            }}
          />
        ),
      }}
      {...getListQueryState(query, items.length)}
      emptyTitle={m.approvals_empty()}
      pagination={toPaginationState(
        query.data?.pagination,
        listPagination.page,
        listPagination.setPage,
        listPagination.handlePageSizeChange,
      )}
    >
      <DataTable table={table} />
    </ListPageShell>
  )
}

export function ApprovalCenterPage() {
  const { id } = route.useSearch()
  const navigate = route.useNavigate()
  const user = useAuthStore((state) => state.auth.user)
  const canRead = evaluateUserPermission(user, 'approval:read')
  const [startOpen, setStartOpen] = useState(false)
  const listState = useKeywordPagination()

  function selectInstance(nextId?: string) {
    void navigate({ search: (current) => ({ ...current, id: nextId }), replace: true })
  }

  function showStarted(nextId: string) {
    setStartOpen(false)
    if (canRead) {
      listState.changeKeyword('')
      void navigate({ search: { id: nextId } })
    }
  }

  const actions = (
    <Can permission="approval:start">
      <Button size="lg" onClick={() => setStartOpen(true)}>
        <Plus />
        {m.approvals_start()}
      </Button>
    </Can>
  )

  return (
    <>
      {canRead ? (
        <InstanceTable actions={actions} listState={listState} onSelect={selectInstance} />
      ) : (
        <Main fluid className="flex justify-end">
          {actions}
        </Main>
      )}
      {canRead && id && (
        <ApprovalDetailDrawer
          key={id}
          id={id}
          onClose={() => selectInstance()}
          onResubmit={showStarted}
        />
      )}
      {startOpen && (
        <Can permission="approval:start">
          <StartApprovalDialog onClose={() => setStartOpen(false)} onStarted={showStarted} />
        </Can>
      )}
    </>
  )
}
