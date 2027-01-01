import { submitBusinessApproval } from '@/app/modules/approvals.gen'
import { downloadExport } from '@/app/modules/exports.gen'
import { Can, canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CodeBlockCopyButton } from '@/components/ui/code-block'
import { Combobox } from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useListTable } from '@/hooks/use-list-table'
import { useListPagination } from '@/hooks/use-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Eye, FileSpreadsheet, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import {
  CreateUsersExportInputSchema,
  EXPORT_JOB_READ_PERMISSION,
  EXPORT_JOB_STATUSES,
  EXPORT_JOB_TYPES,
  type ExportFileFormat,
  type ExportJob,
  type ExportJobStatus,
  type ExportJobType,
} from '@verluma/contract'

import { CancelTask } from './cancel-task'
import {
  taskPollInterval,
  exportStatus,
  EXPORT_FORMAT_BADGES,
  EXPORT_FORMAT_LABELS,
  EXPORT_STATUS_LABELS,
  EXPORT_STATUS_TONES,
  JOB_TYPE_LABELS,
} from './constants'
import type { TaskTabProps } from './index'
import { FormatNotice, useExportFormat } from './transfer-formats'
import { USER_EXPORT_COLUMN_LABELS, UsersExportFilters } from './user-transfer-dialogs'

/**
 * 异步导出标签页：发起导出任务、按类型与状态筛选，并下载已生成的 CSV / XLSX 文件。
 */
export function ExportsTab({ tabBar, detailId, setDetailId }: TaskTabProps) {
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const listPagination = useListPagination()
  const [filterJobType, setFilterJobType] = useState<ExportJobType | undefined>(undefined)
  const [filterStatus, setFilterStatus] = useState<ExportJobStatus | undefined>(undefined)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [requestedType, setCreateJobType] = useState<ExportJobType>()
  const allowedTypes = EXPORT_JOB_TYPES.filter(
    (value) => value !== 'users' && evaluateUserPermission(user, EXPORT_JOB_READ_PERMISSION[value]),
  )
  const createJobType = allowedTypes.find((value) => value === requestedType) ?? allowedTypes.at(0)
  const availability = useExportFormat()
  const { format: createFormat, formats, setSelection } = availability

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
    refetchInterval: ({ state: { data } }) => taskPollInterval(data?.items),
  })

  const detailQuery = useQuery({
    ...orpc.exports.getById.queryOptions({ input: { id: detailId ?? '' } }),
    enabled: detailId !== null,
    staleTime: 0,
    refetchInterval: ({ state: { data } }) => taskPollInterval(data && [data]),
  })

  const canStart =
    canUseOptionalAction(user, 'approval:start') && canUseOptionalAction(user, 'approval:read')
  const submit = useMutation({
    mutationFn: (id: string) => submitBusinessApproval(queryClient, 'export.users.full', id),
    onSuccess: () => toast.success(m.approvals_start_success()),
    onError: (err) => {
      void availability.refresh()
      applyServerError(err)
    },
    onSettled: (_, __, id) => {
      void queryClient.invalidateQueries({
        queryKey: orpc.exports.getById.queryKey({ input: { id } }),
      })
      void queryClient.invalidateQueries({ queryKey: orpc.exports.list.key() })
    },
  })
  const createMutation = useMutation({
    mutationFn: (input: { jobType: ExportJobType; format: ExportFileFormat }) =>
      orpcClient.exports.create(input),
    onSuccess: () => {
      toast.success(m.exports_toast_submitted())
      setDialogOpen(false)
      void queryClient.invalidateQueries({ queryKey: orpc.exports.list.key() })
    },
    onError: (err) => {
      void availability.refresh()
      applyServerError(err)
    },
  })

  const downloadMutation = useMutation({
    mutationFn: downloadExport,
    onError: (err) => applyServerError(err),
  })

  const columns: AdminColumnDef<ExportJob>[] = [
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
          {exportStatus(row.original)}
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
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.transfer_export_details()}
            icon={Eye}
            onClick={() => setDetailId(row.original.id)}
          />
          <RowAction
            label={m.exports_action_download()}
            icon={Download}
            disabled={
              row.original.status !== 'succeeded' ||
              !row.original.resourceId ||
              downloadMutation.isPending
            }
            disabledReason={
              row.original.status !== 'succeeded' || !row.original.resourceId
                ? m.exports_download_disabled()
                : undefined
            }
            onClick={() => downloadMutation.mutate(row.original.id)}
          />
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('exports', { data: items, columns })

  return (
    <>
      <ListPageShell
        emptyIllustration="folder"
        emptyTitle={m.exports_empty_title()}
        tableDisplay={display}
        actions={
          <div className="flex items-center gap-2">
            <Can permission="export:create">
              {createJobType && (
                <>
                  {!dialogOpen && !formats.length && <FormatNotice availability={availability} />}
                  <Button
                    size="lg"
                    disabled={!formats.length}
                    onClick={() => {
                      setSelection(undefined)
                      setDialogOpen(true)
                    }}
                  >
                    <FileSpreadsheet className="size-4" />
                    {m.exports_create()}
                  </Button>
                </>
              )}
            </Can>
            <Button
              variant="outline"
              size="icon-lg"
              onClick={() => {
                void listQuery.refetch()
                if (evaluateUserPermission(user, 'export:create')) {
                  void availability.refresh()
                }
              }}
            >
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
        {...getListQueryState(listQuery, items.length)}
        pagination={toPaginationState(listQuery.data?.pagination, listPagination)}
      >
        <DataTable table={table} />
      </ListPageShell>

      <Dialog
        open={detailId !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDetailId(null)
          }
        }}
      >
        <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{m.transfer_export_details()}</DialogTitle>
            <div className="flex items-center gap-1 pe-6">
              <DialogDescription className="min-w-0 font-mono text-xs wrap-anywhere tabular-nums">
                {detailId}
              </DialogDescription>
              {detailId && (
                <CodeBlockCopyButton
                  value={detailId}
                  aria-label={m.list_copy_field({ field: m.transfer_export_id() })}
                />
              )}
            </div>
          </DialogHeader>
          {detailQuery.data ? (
            <ExportDetails job={detailQuery.data} asOf={detailQuery.dataUpdatedAt} />
          ) : detailQuery.isError ? (
            <>
              <p role="alert">{m.detail_load_failed()}</p>
              <Button variant="outline" onClick={() => void detailQuery.refetch()}>
                {m.common_retry()}
              </Button>
            </>
          ) : (
            <p role="status">{m.route_loading()}</p>
          )}
          {detailId &&
            detailQuery.data &&
            detailQuery.data.ownerId === user?.id &&
            (detailQuery.data.status === 'pending' || detailQuery.data.status === 'running') && (
              <Can permission="export:create">
                <DialogFooter>
                  {canStart &&
                    detailQuery.data.jobType === 'users' &&
                    detailQuery.data.stage === 'approval' &&
                    detailQuery.data.status === 'pending' &&
                    !detailQuery.data.approvalId &&
                    detailQuery.data.deadlineAt &&
                    Date.parse(detailQuery.data.deadlineAt) > detailQuery.dataUpdatedAt && (
                      <Can permission="user:read">
                        {!formats.includes(detailQuery.data.format) && (
                          <FormatNotice availability={availability} blocked />
                        )}
                        <Button
                          disabled={
                            submit.isPending ||
                            detailQuery.isFetching ||
                            !formats.includes(detailQuery.data.format)
                          }
                          onClick={() => submit.mutate(detailId)}
                        >
                          {m.approvals_start_confirm()}
                        </Button>
                      </Can>
                    )}
                  <CancelTask id={detailId} kind="exports" close={() => setDetailId(null)} />
                </DialogFooter>
              </Can>
            )}
          {detailQuery.data?.status === 'succeeded' && detailQuery.data.resourceId && (
            <DialogFooter>
              <Button
                disabled={downloadMutation.isPending}
                onClick={() => {
                  if (detailId) {
                    downloadMutation.mutate(detailId)
                  }
                }}
              >
                <Download />
                {m.exports_action_download()}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      {createJobType && (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen} disablePointerDismissal>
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
                  options={allowedTypes.map((value) => ({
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
                  value={createFormat ?? ''}
                  disabled={!formats.length || createMutation.isPending}
                  onValueChange={(value) => setSelection(value as ExportFileFormat)}
                  options={formats.map((value) => ({
                    value,
                    label: EXPORT_FORMAT_LABELS[value](),
                  }))}
                  aria-label={m.exports_field_format()}
                  className="w-full"
                />
                <FormatNotice availability={availability} />
                {createFormat && (
                  <p className="text-muted-foreground text-xs">
                    {createFormat === 'csv' ? m.exports_format_hint_csv() : m.exports_format_hint()}
                  </p>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                {m.common_cancel()}
              </Button>
              <Button
                type="button"
                disabled={!createFormat || createMutation.isPending}
                onClick={() => {
                  if (createFormat) {
                    setSelection(createFormat)
                    createMutation.mutate({ jobType: createJobType, format: createFormat })
                  }
                }}
              >
                {m.exports_confirm_create()}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

function ExportDetails({ job, asOf }: { job: ExportJob; asOf: number }) {
  const expired =
    job.errorCode === 'APPROVAL_EXPIRED' ||
    (job.stage === 'approval' && job.deadlineAt && Date.parse(job.deadlineAt) <= asOf)
  const selection = CreateUsersExportInputSchema.safeParse({
    filters: job.filters ?? {},
    columns: job.columns,
    format: job.format,
  })
  const fileState =
    job.stage === 'cancelled'
      ? m.transfer_cancelled()
      : job.stage === 'approval'
        ? m.transfer_approval()
        : job.status === 'succeeded'
          ? job.resourceId
            ? m.transfer_file_ready()
            : m.transfer_file_unavailable()
          : job.status === 'failed'
            ? m.transfer_file_failed()
            : m.transfer_file_pending()
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{m.exports_col_job_type()}</dt>
        <dd>{JOB_TYPE_LABELS[job.jobType]()}</dd>
        <dt className="text-muted-foreground">{m.exports_col_format()}</dt>
        <dd>{EXPORT_FORMAT_BADGES[job.format]()}</dd>
        <dt className="text-muted-foreground">{m.exports_col_status()}</dt>
        <dd>
          <StatusBadge tone={EXPORT_STATUS_TONES[job.status]}>{exportStatus(job)}</StatusBadge>
        </dd>
        <dt className="text-muted-foreground">{m.transfer_export_actual_count()}</dt>
        <dd className="tabular-nums">{job.rowCount ?? '—'}</dd>
        <dt className="text-muted-foreground">{m.transfer_file_status()}</dt>
        <dd>{fileState}</dd>
      </dl>
      {expired ? (
        <p role="alert" className="text-destructive text-sm">
          {m.transfer_export_expired()}
        </p>
      ) : (
        job.stage === 'approval' && (
          <div className="bg-muted space-y-1 rounded-md p-3 text-sm">
            <p>{job.approvalId ? m.transfer_approval_submitted() : m.transfer_approval_hint()}</p>
            {job.approvalId && <p>{m.transfer_export_withdraw_first()}</p>}
            {job.deadlineAt && (
              <p className="tabular-nums">
                {m.transfer_approval_by({ time: formatDateTime(job.deadlineAt) })}
              </p>
            )}
          </div>
        )
      )}
      {job.errorMessage && <p className="text-destructive text-sm">{job.errorMessage}</p>}
      <div className="space-y-2 border-t pt-3">
        <h3 className="text-sm font-medium">{m.transfer_export_conditions()}</h3>
        {selection.success ? (
          <>
            <UsersExportFilters filters={selection.data.filters} />
            <p className="text-sm">
              {m.transfer_export_columns()}
              {' · '}
              {selection.data.columns.map((id) => USER_EXPORT_COLUMN_LABELS[id]()).join(' / ')}
            </p>
          </>
        ) : job.filters ? (
          <pre className="bg-muted overflow-x-auto rounded-md p-2 text-xs">
            {JSON.stringify(job.filters, null, 2)}
          </pre>
        ) : (
          <p className="text-muted-foreground text-sm">{m.transfer_export_unfiltered()}</p>
        )}
      </div>
    </div>
  )
}
