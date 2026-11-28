import { Can } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Download, FileSpreadsheet, RefreshCw } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { toast } from 'sonner'

import {
  EXPORT_FILE_FORMATS,
  EXPORT_JOB_STATUSES,
  EXPORT_JOB_TYPES,
  type ExportFileFormat,
  type ExportJob,
  type ExportJobStatus,
  type ExportJobType,
} from '@verluma/contract'

import {
  EXPORT_FORMAT_BADGES,
  EXPORT_FORMAT_LABELS,
  EXPORT_STATUS_LABELS,
  EXPORT_STATUS_TONES,
  JOB_TYPE_LABELS,
} from './constants'

/**
 * 异步导出标签页：发起导出任务、按类型与状态筛选，并下载已生成的 CSV / XLSX 文件。
 */
export function ExportsTab({ tabBar }: { tabBar: ReactNode }) {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [filterJobType, setFilterJobType] = useState<ExportJobType | undefined>(undefined)
  const [filterStatus, setFilterStatus] = useState<ExportJobStatus | undefined>(undefined)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [createJobType, setCreateJobType] = useState<ExportJobType>('dicts')
  const [createFormat, setCreateFormat] = useState<ExportFileFormat>('xlsx')

  const listQuery = useQuery({
    ...orpc.exports.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        jobType: filterJobType,
        status: filterStatus,
      },
    }),
    placeholderData: keepPreviousData,
  })

  const createMutation = useMutation({
    mutationFn: (input: { jobType: ExportJobType; format: ExportFileFormat }) =>
      orpcClient.exports.create(input),
    onSuccess: () => {
      toast.success(m.exports_toast_submitted())
      setDialogOpen(false)
      void queryClient.invalidateQueries({ queryKey: orpc.exports.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const downloadMutation = useMutation({
    mutationFn: (id: string) => orpcClient.exports.presignDownload({ id }),
    onSuccess: (res) => {
      window.open(res.downloadUrl, '_blank', 'noopener,noreferrer')
    },
    onError: (err) => applyServerError(err),
  })

  const columns: ColumnDef<ExportJob>[] = [
    {
      accessorKey: 'jobType',
      header: m.exports_col_job_type(),
      meta: { className: 'min-w-24' },
      cell: ({ row }) => JOB_TYPE_LABELS[row.original.jobType](),
    },
    {
      accessorKey: 'format',
      header: m.exports_col_format(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => (
        <Badge variant="outline">{EXPORT_FORMAT_BADGES[row.original.format]()}</Badge>
      ),
    },
    {
      accessorKey: 'status',
      header: m.exports_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => (
        <StatusBadge tone={EXPORT_STATUS_TONES[row.original.status]}>
          {EXPORT_STATUS_LABELS[row.original.status]()}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'rowCount',
      header: m.exports_col_row_count(),
      meta: { className: 'w-32 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.rowCount ?? '—'}</span>,
    },
    {
      accessorKey: 'createdAt',
      header: m.exports_col_created_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.createdAt)}
        </time>
      ),
    },
    {
      accessorKey: 'completedAt',
      header: m.exports_col_completed_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {row.original.completedAt ? formatDateTime(row.original.completedAt) : '—'}
        </time>
      ),
    },
    {
      id: 'actions',
      header: m.exports_col_actions(),
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.exports_action_download()}
            icon={Download}
            disabled={row.original.status !== 'succeeded' || downloadMutation.isPending}
            disabledReason={
              row.original.status !== 'succeeded' ? m.exports_download_disabled() : undefined
            }
            onClick={() => downloadMutation.mutate(row.original.id)}
          />
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

  return (
    <>
      <ListPageShell
        actions={
          <div className="flex items-center gap-2">
            <Can permission="export:create">
              <Button onClick={() => setDialogOpen(true)}>
                <FileSpreadsheet className="size-4" />
                {m.exports_create()}
              </Button>
            </Can>
            <Button variant="outline" size="icon" onClick={() => void listQuery.refetch()}>
              <RefreshCw className="size-4" />
            </Button>
          </div>
        }
        filters={
          <>
            {tabBar}
            <ListFilterSelect<ExportJobType>
              value={filterJobType}
              onValueChange={(value) => {
                setFilterJobType(value)
                listPagination.resetPage()
              }}
              options={EXPORT_JOB_TYPES.map((value) => ({
                value,
                label: JOB_TYPE_LABELS[value](),
              }))}
              allLabel={m.exports_all_job_types()}
            />
            <ListFilterSelect<ExportJobStatus>
              value={filterStatus}
              onValueChange={(value) => {
                setFilterStatus(value)
                listPagination.resetPage()
              }}
              options={EXPORT_JOB_STATUSES.map((value) => ({
                value,
                label: EXPORT_STATUS_LABELS[value](),
              }))}
              allLabel={m.exports_all_statuses()}
            />
          </>
        }
        isLoading={listQuery.isLoading}
        isRefreshing={listQuery.isFetching && !listQuery.isLoading}
        isError={listQuery.isError}
        onRetry={() => void listQuery.refetch()}
        isEmpty={!listQuery.isLoading && items.length === 0}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable table={table} />
      </ListPageShell>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{m.exports_dialog_title()}</DialogTitle>
            <DialogDescription>{m.exports_dialog_desc()}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-sm font-medium">{m.exports_field_job_type()}</p>
              <Combobox
                value={createJobType}
                onValueChange={(value) => setCreateJobType(value as ExportJobType)}
                options={EXPORT_JOB_TYPES.map((value) => ({
                  value,
                  label: JOB_TYPE_LABELS[value](),
                }))}
                aria-label={m.exports_field_job_type()}
                className="w-full"
              />
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">{m.exports_field_format()}</p>
              <Combobox
                value={createFormat}
                onValueChange={(value) => setCreateFormat(value as ExportFileFormat)}
                options={EXPORT_FILE_FORMATS.map((value) => ({
                  value,
                  label: EXPORT_FORMAT_LABELS[value](),
                }))}
                aria-label={m.exports_field_format()}
                className="w-full"
              />
              <p className="text-muted-foreground text-xs">{m.exports_format_hint()}</p>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
              {m.common_cancel()}
            </Button>
            <Button
              type="button"
              disabled={createMutation.isPending}
              onClick={() =>
                createMutation.mutate({ jobType: createJobType, format: createFormat })
              }
            >
              {m.exports_confirm_create()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
