import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { useRouteKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { applyServerError, isTransientRequestError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { uploadPresignedFile } from '@/lib/presigned-upload'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Trash2, Upload } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { type ListResourcesOutput } from '@verluma/contract'

type Resource = ListResourcesOutput['items'][number]

export function ResourcesPage() {
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const { listPagination, keyword, changeKeyword } = useRouteKeywordPagination()
  const [upload, setUpload] = useState<AbortController | null>(null)
  const [confirming, setConfirming] = useState(false)
  const uploading = Boolean(upload || confirming)
  useEffect(() => () => upload?.abort(), [upload])
  const [deletingResource, setDeletingResource] = useState<Resource | null>(null)

  const listQuery = useQuery({
    ...orpc.resources.list.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        ...(keyword ? { keyword } : {}),
      },
    }),
    placeholderData: keepPreviousData,
  })

  const downloadMutation = useMutation({
    mutationFn: (id: string) =>
      orpcClient.resources.presignDownload({ id, disposition: 'attachment' }),
    onSuccess: (res) => {
      window.open(res.downloadUrl, '_blank', 'noopener,noreferrer')
    },
    onError: (err) => applyServerError(err),
  })

  const removeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.resources.remove({ id }),
    onSuccess: () => {
      toast.success(m.resources_toast_deleted())
      setDeletingResource(null)
      void queryClient.invalidateQueries({ queryKey: orpc.resources.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  async function handleFileSelected(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || uploading) {
      return
    }
    if (file.size === 0) {
      toast.error(m.common_file_empty())
      return
    }
    const controller = new AbortController()
    setUpload(controller)
    const { signal } = controller
    let confirmation: AbortSignal | undefined
    try {
      const presigned = await orpcClient.resources.presignUpload(
        {
          originalName: file.name,
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          visibility: 'private',
        },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) },
      )
      await uploadPresignedFile(
        file,
        presigned,
        (status) => m.resources_upload_failed({ status }),
        signal,
      )
      signal.throwIfAborted()
      setUpload(null)
      setConfirming(true)
      confirmation = AbortSignal.timeout(60_000)
      await orpcClient.resources.confirmUpload(
        { id: presigned.resourceId },
        { signal: confirmation },
      )
      toast.success(m.resources_toast_uploaded({ name: file.name }))
    } catch (error) {
      if (confirmation && (confirmation.aborted || isTransientRequestError(error))) {
        toast.error(m.upload_check_result())
      } else if (error instanceof DOMException && error.name === 'TimeoutError') {
        toast.error(m.upload_timed_out())
      } else if (confirmation || !signal.aborted) {
        applyServerError(error)
      }
    } finally {
      setUpload(null)
      setConfirming(false)
      void queryClient.invalidateQueries({ queryKey: orpc.resources.list.key() })
    }
  }

  const columns: AdminColumnDef<Resource>[] = [
    {
      accessorKey: 'originalName',
      header: m.resources_col_filename(),
      meta: { className: 'min-w-48' },
    },
    {
      accessorKey: 'mimeType',
      header: m.resources_col_mime(),
      meta: { className: 'w-56' },
      cell: ({ row }) => (
        <CodeValue className="max-w-56" title={row.original.mimeType}>
          {row.original.mimeType}
        </CodeValue>
      ),
    },
    {
      accessorKey: 'sizeBytes',
      header: m.resources_col_size(),
      meta: { className: 'w-32 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.sizeBytes}</span>,
    },
    {
      accessorKey: 'status',
      header: m.resources_col_status(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => (
        <StatusBadge tone={row.original.status === 'uploaded' ? 'success' : 'warning'}>
          {row.original.status === 'uploaded'
            ? m.resources_status_uploaded()
            : m.resources_status_pending()}
        </StatusBadge>
      ),
    },
    {
      id: 'actions',
      header: m.resources_col_actions(),
      cell: ({ row }) => (
        <RowActions>
          <RowAction
            label={m.resources_action_download()}
            icon={Download}
            disabled={row.original.status !== 'uploaded' || downloadMutation.isPending}
            disabledReason={
              row.original.status !== 'uploaded' ? m.resources_download_disabled() : undefined
            }
            onClick={() => downloadMutation.mutate(row.original.id)}
          />
          <Can permission="resource:write">
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <RowAction
              label={m.resources_action_delete()}
              icon={Trash2}
              tone="destructive"
              disabled={row.original.managedByModule}
              disabledReason={
                row.original.managedByModule ? m.resources_delete_disabled() : undefined
              }
              onClick={() => setDeletingResource(row.original)}
            />
          </Can>
        </RowActions>
      ),
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('resources', { data: items, columns })

  return (
    <>
      <ListPageShell
        onClearSearch={keyword ? () => changeKeyword('') : undefined}
        tableDisplay={display}
        actions={
          <Can permission="resource:write">
            <input
              ref={fileInputRef}
              type="file"
              disabled={uploading}
              className="hidden"
              onChange={(e) => void handleFileSelected(e)}
            />
            <Button size="lg" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
              <Upload className="size-4" />
              {uploading ? m.resources_upload_pending() : m.resources_upload()}
            </Button>
            {upload && (
              <Button size="lg" variant="outline" onClick={() => upload.abort()}>
                {m.upload_cancel()}
              </Button>
            )}
          </Can>
        }
        filters={
          <TableSearchInput
            value={keyword}
            onChange={changeKeyword}
            placeholder={m.resources_search_placeholder()}
          />
        }
        {...getListQueryState(listQuery, items.length)}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable table={table} />
      </ListPageShell>

      <ConfirmDialog
        open={Boolean(deletingResource)}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingResource(null)
          }
        }}
        destructive
        title={m.resources_confirm_title()}
        desc={m.resources_confirm_desc({ name: deletingResource?.originalName ?? '' })}
        confirmText={m.resources_confirm_delete()}
        isLoading={removeMutation.isPending}
        handleConfirm={() => {
          if (deletingResource) {
            removeMutation.mutate(deletingResource.id)
          }
        }}
      />
    </>
  )
}
