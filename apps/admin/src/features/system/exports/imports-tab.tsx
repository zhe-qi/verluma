import { Can } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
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
import { Input } from '@/components/ui/input'
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Download, FileDown, FileSpreadsheet, RefreshCw, Upload } from 'lucide-react'
import { useState, type ChangeEvent, type ReactNode } from 'react'
import { toast } from 'sonner'

import {
  IMPORT_JOB_STATUSES,
  IMPORT_JOB_TYPES,
  IMPORT_MAX_FILE_BYTES,
  type ExportFileFormat,
  type ImportJob,
  type ImportJobStatus,
  type ImportJobType,
} from '@verluma/contract'

import { IMPORT_JOB_TYPE_LABELS, IMPORT_STATUS_LABELS, IMPORT_STATUS_TONES } from './constants'

const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** 将 Base64 内容解码为浏览器 Blob，供模板与错误报告下载复用。 */
function base64ToBlob(contentBase64: string, mimeType: string): Blob {
  const binary = atob(contentBase64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return new Blob([bytes], { type: mimeType })
}

/** 触发浏览器下载本地生成的 Blob，并在完成后回收对象 URL。 */
function triggerBlobDownload(filename: string, mimeType: string, contentBase64: string): void {
  const url = URL.createObjectURL(base64ToBlob(contentBase64, mimeType))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/** 依据扩展名推断上传 MIME 类型，覆盖部分浏览器未填充 `File.type` 的场景。 */
function resolveMimeType(file: File): string {
  if (file.type) {
    return file.type
  }
  return file.name.toLowerCase().endsWith('.xlsx') ? XLSX_MIME_TYPE : 'text/csv'
}

/**
 * 异步导入标签页：下载模板、上传源文件发起批量导入，并跟踪任务进度与错误行报告。
 */
export function ImportsTab({ tabBar }: { tabBar: ReactNode }) {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [filterJobType, setFilterJobType] = useState<ImportJobType | undefined>(undefined)
  const [filterStatus, setFilterStatus] = useState<ImportJobStatus | undefined>(undefined)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [createJobType, setCreateJobType] = useState<ImportJobType>('users')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)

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
  })

  const templateMutation = useMutation({
    mutationFn: (format: ExportFileFormat) =>
      orpcClient.imports.downloadTemplate({ jobType: 'users', format }),
    onSuccess: (res) => {
      triggerBlobDownload(res.filename, res.mimeType, res.contentBase64)
      toast.success(m.imports_toast_template_downloaded())
    },
    onError: (err) => applyServerError(err),
  })

  const createMutation = useMutation({
    mutationFn: async (input: { jobType: ImportJobType; file: File }) => {
      const { jobType, file } = input
      const presigned = await orpcClient.imports.presignUpload({
        jobType,
        filename: file.name,
        mimeType: resolveMimeType(file),
        sizeBytes: Math.max(1, file.size),
      })
      const uploadResponse = await fetch(presigned.uploadUrl, {
        method: presigned.method,
        headers: presigned.headers,
        body: file,
      })
      if (!uploadResponse.ok) {
        throw new Error(m.imports_upload_failed())
      }
      return orpcClient.imports.create({
        jobType,
        sourceObjectKey: presigned.objectKey,
        originalFilename: file.name,
      })
    },
    onSuccess: () => {
      toast.success(m.imports_toast_submitted())
      setDialogOpen(false)
      setSelectedFile(null)
      setFileError(null)
      void queryClient.invalidateQueries({ queryKey: orpc.imports.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const errorReportMutation = useMutation({
    mutationFn: (id: string) => orpcClient.imports.presignErrorReportDownload({ id }),
    onSuccess: (res) => {
      window.open(res.downloadUrl, '_blank', 'noopener,noreferrer')
    },
    onError: (err) => applyServerError(err),
  })

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null
    setFileError(null)
    if (!file) {
      setSelectedFile(null)
      return
    }
    if (file.size > IMPORT_MAX_FILE_BYTES) {
      setSelectedFile(null)
      setFileError(m.imports_file_too_large())
      return
    }
    setSelectedFile(file)
  }

  function handleDialogOpenChange(open: boolean) {
    setDialogOpen(open)
    if (!open) {
      setSelectedFile(null)
      setFileError(null)
    }
  }

  function handleSubmit() {
    if (!selectedFile) {
      setFileError(m.imports_file_required())
      return
    }
    createMutation.mutate({ jobType: createJobType, file: selectedFile })
  }

  const columns: ColumnDef<ImportJob>[] = [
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
          {IMPORT_STATUS_LABELS[row.original.status]()}
        </StatusBadge>
      ),
    },
    {
      id: 'stats',
      header: m.imports_col_stats(),
      meta: { className: 'w-48 text-end' },
      cell: ({ row }) => (
        <span className="text-xs tabular-nums">
          {row.original.totalRows ?? '—'} / {row.original.successRows ?? '—'} /{' '}
          {row.original.failedRows ?? '—'}
        </span>
      ),
    },
    {
      accessorKey: 'errorMessage',
      header: m.imports_col_error(),
      meta: { className: 'w-64' },
      cell: ({ row }) => (
        <span className="text-muted-foreground line-clamp-1 max-w-56 text-xs">
          {row.original.errorMessage ?? '—'}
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
      meta: { className: 'w-28 text-end' },
      cell: ({ row }) => (
        <RowActions>
          {row.original.errorResourceId ? (
            <RowAction
              label={m.imports_action_error_report()}
              icon={Download}
              disabled={errorReportMutation.isPending}
              onClick={() => errorReportMutation.mutate(row.original.id)}
            />
          ) : (
            <span className="text-muted-foreground text-xs">—</span>
          )}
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
          <div className="flex flex-wrap items-center gap-2">
            <Can permission="import:create">
              <Button
                variant="outline"
                disabled={templateMutation.isPending}
                onClick={() => templateMutation.mutate('xlsx')}
              >
                <FileDown className="size-4" />
                {m.imports_download_xlsx()}
              </Button>
              <Button
                variant="outline"
                disabled={templateMutation.isPending}
                onClick={() => templateMutation.mutate('csv')}
              >
                <FileDown className="size-4" />
                {m.imports_download_csv()}
              </Button>
              <Button onClick={() => setDialogOpen(true)}>
                <Upload className="size-4" />
                {m.imports_create()}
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
        isLoading={listQuery.isLoading}
        isRefreshing={listQuery.isFetching && !listQuery.isLoading}
        isError={listQuery.isError}
        onRetry={() => void listQuery.refetch()}
        isEmpty={!listQuery.isLoading && items.length === 0}
        emptyTitle={m.imports_empty_title()}
        emptyDescription={m.imports_empty_desc()}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable table={table} />
      </ListPageShell>

      <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{m.imports_dialog_title()}</DialogTitle>
            <DialogDescription>{m.imports_dialog_desc()}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-sm font-medium">{m.imports_field_job_type()}</p>
              <Combobox
                value={createJobType}
                onValueChange={(value) => setCreateJobType(value as ImportJobType)}
                options={IMPORT_JOB_TYPES.map((value) => ({
                  value,
                  label: IMPORT_JOB_TYPE_LABELS[value](),
                }))}
                aria-label={m.imports_field_job_type()}
                className="w-full"
              />
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium">{m.imports_field_file()}</p>
              <Input type="file" accept=".xlsx,.csv" onChange={handleFileChange} />
              {selectedFile ? (
                <p className="text-muted-foreground flex items-center gap-1 text-xs">
                  <FileSpreadsheet className="size-3.5" />
                  {m.imports_file_selected({
                    name: selectedFile.name,
                    size: Math.max(1, Math.round(selectedFile.size / 1024)),
                  })}
                </p>
              ) : null}
              {fileError ? <p className="text-destructive text-xs">{fileError}</p> : null}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
              {m.common_cancel()}
            </Button>
            <Button type="button" disabled={createMutation.isPending} onClick={handleSubmit}>
              {m.imports_confirm()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
