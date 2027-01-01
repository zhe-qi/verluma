import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useListTable } from '@/hooks/use-list-table'
import { useListPagination } from '@/hooks/use-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query'
import { Download, Eye, RefreshCw } from 'lucide-react'
import { useState } from 'react'

import {
  IMPORT_JOB_STATUSES,
  IMPORT_JOB_TYPES,
  type ImportJob,
  type ImportJobStatus,
  type ImportJobType,
} from '@verluma/contract'

import {
  IMPORT_JOB_TYPE_LABELS,
  IMPORT_STATUS_LABELS,
  IMPORT_STATUS_TONES,
  importStatus,
  taskPollInterval,
} from './constants'
import { ImportReview } from './import-review'
import type { TaskTabProps } from './index'
import { FormatNotice, useTransferFormats } from './transfer-formats'

export function ImportsTab({ tabBar, detailId, setDetailId }: TaskTabProps) {
  const availability = useTransferFormats('imports')
  const listPagination = useListPagination()
  const [filterJobType, setFilterJobType] = useState<ImportJobType | undefined>(undefined)
  const [filterStatus, setFilterStatus] = useState<ImportJobStatus | undefined>(undefined)
  const listQuery = useQuery({
    ...orpc.imports.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        jobType: filterJobType,
        status: filterStatus,
      },
    }),
    placeholderData: keepPreviousData,
    refetchInterval: ({ state: { data } }) => taskPollInterval(data?.items),
  })

  const errorReportMutation = useMutation({
    mutationFn: (id: string) => orpcClient.imports.presignErrorReportDownload({ id }),
    onSuccess: (res) => {
      window.open(res.downloadUrl, '_blank', 'noopener,noreferrer')
    },
    onError: (err) => applyServerError(err),
  })

  const columns: AdminColumnDef<ImportJob>[] = [
    {
      accessorKey: 'jobType',
      header: m.imports_col_job_type(),
      meta: { className: 'w-40' },
      cell: ({ row }) => IMPORT_JOB_TYPE_LABELS[row.original.jobType](),
    },
    {
      accessorKey: 'originalFilename',
      header: m.imports_col_filename(),
      meta: { className: 'min-w-48' },
      cell: ({ row }) => (
        <span className="block w-full truncate text-xs" title={row.original.originalFilename}>
          {row.original.originalFilename}
        </span>
      ),
    },
    {
      accessorKey: 'status',
      header: m.imports_col_status(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => (
        <StatusBadge tone={IMPORT_STATUS_TONES[row.original.status]}>
          {importStatus(row.original)}
        </StatusBadge>
      ),
    },
    {
      id: 'stats',
      header: m.imports_col_stats(),
      meta: { className: 'w-48 text-end' },
      cell: ({ row }) => (
        <span className="text-xs tabular-nums">
          {row.original.totalRows ?? '—'} / {row.original.validatedRows ?? '—'} /{' '}
          {row.original.successRows ?? '—'} / {row.original.failedRows ?? '—'}
        </span>
      ),
    },
    {
      accessorKey: 'errorMessage',
      header: m.imports_col_error(),
      meta: { className: 'w-64' },
      cell: ({ row }) => (
        <span className="text-muted-foreground block max-w-56 text-xs wrap-break-word">
          {row.original.errorMessage ??
            (row.original.errorResourceId ? m.transfer_retry_password_hint() : '—')}
        </span>
      ),
    },
    {
      accessorKey: 'createdAt',
      header: m.imports_col_created_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
    {
      accessorKey: 'completedAt',
      header: m.imports_col_completed_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {row.original.completedAt ? formatDateTime(row.original.completedAt) : '—'}
        </time>
      ),
    },
    {
      id: 'actions',
      header: m.imports_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.transfer_import_details()}
            icon={Eye}
            onClick={() => setDetailId(row.original.id)}
          />
          {row.original.errorResourceId && row.original.reportStatus === 'succeeded' && (
            <RowAction
              label={m.transfer_download_failed_rows()}
              icon={Download}
              disabled={errorReportMutation.isPending}
              onClick={() => errorReportMutation.mutate(row.original.id)}
            />
          )}
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('imports', { data: items, columns })

  return (
    <>
      <ListPageShell
        emptyIllustration="folder"
        tableDisplay={display}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <FormatNotice availability={availability} />
            <Button variant="outline" size="icon-lg" onClick={() => void listQuery.refetch()}>
              <RefreshCw className="size-4" />
            </Button>
          </div>
        }
        filters={
          <>
            {tabBar}
            <ListFilterSelect<ImportJobType>
              value={filterJobType}
              onValueChange={(value) => {
                setFilterJobType(value)
                listPagination.resetPage()
              }}
              options={IMPORT_JOB_TYPES.map((value) => ({
                value,
                label: IMPORT_JOB_TYPE_LABELS[value](),
              }))}
              allLabel={m.imports_all_job_types()}
            />
            <ListFilterSelect<ImportJobStatus>
              value={filterStatus}
              onValueChange={(value) => {
                setFilterStatus(value)
                listPagination.resetPage()
              }}
              options={IMPORT_JOB_STATUSES.map((value) => ({
                value,
                label: IMPORT_STATUS_LABELS[value](),
              }))}
              allLabel={m.imports_all_statuses()}
            />
          </>
        }
        {...getListQueryState(listQuery, items.length)}
        emptyTitle={m.imports_empty_title()}
        pagination={toPaginationState(listQuery.data?.pagination, listPagination)}
      >
        <DataTable table={table} />
      </ListPageShell>
      {detailId && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setDetailId(null)
            }
          }}
        >
          <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>{m.transfer_import_details()}</DialogTitle>
            </DialogHeader>
            <ImportReview
              key={detailId}
              id={detailId}
              close={() => setDetailId(null)}
              downloadReport={
                <Button
                  variant="outline"
                  disabled={errorReportMutation.isPending}
                  onClick={() => errorReportMutation.mutate(detailId)}
                >
                  <Download />
                  {m.transfer_download_failed_rows()}
                </Button>
              }
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
