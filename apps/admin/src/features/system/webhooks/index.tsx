import { Can } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { ListFilterSelect } from '@/components/list-filter-select'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { StatusBadge, type StatusTone } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Eye, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { type WebhookEventStatus, type WebhookEventSummary } from '@verluma/contract'

import { WebhookDetailDrawer } from './webhook-detail-drawer'
import {
  describeProvider,
  getWebhookProviderOptions,
  getWebhookStatusOptions,
  isReplayable,
  WEBHOOK_STATUS_META,
} from './webhook-meta'

/**
 * Webhook 回调运维页：列表筛选、详情抽屉、手工重放与兜底巡检。
 * 手工重放与兜底巡检均为写操作，统一包裹在 `ops:write` 权限门禁内。
 */
const WEBHOOK_STATUS_TONES: Record<WebhookEventStatus, StatusTone> = {
  received: 'warning',
  processing: 'info',
  processed: 'success',
  failed: 'danger',
}

export function WebhooksPage() {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [keyword, setKeyword] = useState('')
  const [provider, setProvider] = useState<string | undefined>(undefined)
  const [status, setStatus] = useState<WebhookEventStatus | undefined>(undefined)
  const [pendingReplay, setPendingReplay] = useState<WebhookEventSummary | null>(null)
  const [reconcileOpen, setReconcileOpen] = useState(false)
  const detailDrawer = useDetailDrawer<WebhookEventSummary>()

  const listQuery = useQuery({
    ...orpc.ops.listWebhookEvents.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword || undefined,
        provider,
        status,
      },
    }),
    placeholderData: keepPreviousData,
  })

  const replayMutation = useMutation({
    mutationFn: (id: string) => orpcClient.ops.replayWebhookEvent({ id }),
    onSuccess: () => {
      toast.success(m.webhooks_toast_replayed())
      setPendingReplay(null)
      void queryClient.invalidateQueries({ queryKey: orpc.ops.listWebhookEvents.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.ops.getWebhookEventById.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const reconcileMutation = useMutation({
    mutationFn: () => orpcClient.ops.reconcileWebhooks({}),
    onSuccess: (result) => {
      toast.success(m.webhooks_toast_reconciled({ count: result.requeued }))
      setReconcileOpen(false)
      void queryClient.invalidateQueries({ queryKey: orpc.ops.listWebhookEvents.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const columns: ColumnDef<WebhookEventSummary>[] = [
    {
      accessorKey: 'provider',
      header: m.webhooks_col_provider(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => <Badge variant="outline">{describeProvider(row.original.provider)}</Badge>,
    },
    {
      accessorKey: 'merchantAccount',
      header: m.webhooks_col_merchant(),
      meta: { className: 'w-44' },
      cell: ({ row }) => (
        <span
          className="block max-w-40 truncate font-mono text-xs"
          title={row.original.merchantAccount}
        >
          {row.original.merchantAccount}
        </span>
      ),
    },
    {
      accessorKey: 'eventId',
      header: m.webhooks_col_event_id(),
      meta: { className: 'w-56' },
      cell: ({ row }) => (
        <span
          className="block max-w-48 truncate font-mono text-xs tabular-nums"
          title={row.original.eventId}
        >
          {row.original.eventId}
        </span>
      ),
    },
    {
      accessorKey: 'status',
      header: m.webhooks_col_status(),
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => {
        const meta = WEBHOOK_STATUS_META[row.original.status]
        return (
          <StatusBadge tone={WEBHOOK_STATUS_TONES[row.original.status]}>{meta.label()}</StatusBadge>
        )
      },
    },
    {
      accessorKey: 'attempts',
      header: m.webhooks_col_attempts(),
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.attempts}</span>,
    },
    {
      accessorKey: 'lastError',
      header: m.webhooks_col_last_error(),
      cell: ({ row }) =>
        row.original.lastError ? (
          <span className="block w-full truncate text-xs" title={row.original.lastError}>
            {row.original.lastError}
          </span>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      accessorKey: 'receivedAt',
      header: m.webhooks_col_received_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.receivedAt)}
        </time>
      ),
    },
    {
      accessorKey: 'processedAt',
      header: m.webhooks_col_processed_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) =>
        row.original.processedAt ? (
          <time className="text-muted-foreground text-xs tabular-nums">
            {formatDateTime(row.original.processedAt)}
          </time>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      id: 'actions',
      header: m.webhooks_col_actions(),
      meta: { className: 'w-28 text-end' },
      cell: ({ row }) => {
        const replayable = isReplayable(row.original.status)
        return (
          <RowActions>
            <RowAction
              label={m.webhooks_action_detail()}
              icon={Eye}
              onClick={() => detailDrawer.show(row.original)}
            />
            <Can permission="ops:write">
              <RowAction
                label={m.webhooks_action_replay()}
                icon={RotateCcw}
                disabled={!replayable}
                disabledReason={m.webhooks_replay_disabled()}
                onClick={() => setPendingReplay(row.original)}
              />
            </Can>
          </RowActions>
        )
      },
    },
  ]

  const items = listQuery.data?.items ?? EMPTY_ARRAY
  const table = useReactTable({ data: items, columns, getCoreRowModel: getCoreRowModel() })

  return (
    <>
      <ListPageShell
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
              <RefreshCw className="size-3.5" />
              {m.webhooks_refresh()}
            </Button>
            <Can permission="ops:write">
              <Button size="sm" onClick={() => setReconcileOpen(true)}>
                <ShieldCheck className="size-3.5" />
                {m.webhooks_reconcile()}
              </Button>
            </Can>
          </>
        }
        filters={
          <>
            <TableSearchInput
              value={keyword}
              onChange={(value) => {
                setKeyword(value)
                listPagination.resetPage()
              }}
              placeholder={m.webhooks_search_placeholder()}
              className="sm:w-96"
            />
            <ListFilterSelect<WebhookEventStatus>
              value={status}
              onValueChange={(value) => {
                setStatus(value)
                listPagination.resetPage()
              }}
              options={getWebhookStatusOptions()}
              allLabel={m.webhooks_all_statuses()}
            />
            <ListFilterSelect<string>
              value={provider}
              onValueChange={(value) => {
                setProvider(value)
                listPagination.resetPage()
              }}
              options={getWebhookProviderOptions()}
              allLabel={m.webhooks_all_providers()}
            />
          </>
        }
        isLoading={listQuery.isLoading}
        isRefreshing={listQuery.isFetching && !listQuery.isLoading}
        isError={listQuery.isError}
        onRetry={() => void listQuery.refetch()}
        isEmpty={!listQuery.isLoading && items.length === 0}
        emptyTitle={m.webhooks_empty_title()}
        emptyDescription={m.webhooks_empty_desc()}
        pagination={toPaginationState(
          listQuery.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable table={table} />
      </ListPageShell>

      <WebhookDetailDrawer
        open={detailDrawer.open}
        onOpenChange={detailDrawer.onOpenChange}
        onOpenChangeComplete={detailDrawer.onOpenChangeComplete}
        eventId={detailDrawer.selected?.id ?? null}
        onRequestReplay={(event) => setPendingReplay(event)}
      />

      <ConfirmDialog
        open={pendingReplay !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingReplay(null)
          }
        }}
        title={m.webhooks_replay_confirm_title()}
        desc={
          pendingReplay ? m.webhooks_replay_confirm_desc({ eventId: pendingReplay.eventId }) : ''
        }
        confirmText={m.webhooks_replay_confirm_action()}
        isLoading={replayMutation.isPending}
        handleConfirm={() => {
          if (pendingReplay) {
            replayMutation.mutate(pendingReplay.id)
          }
        }}
      />

      <ConfirmDialog
        open={reconcileOpen}
        onOpenChange={setReconcileOpen}
        title={m.webhooks_reconcile_confirm_title()}
        desc={m.webhooks_reconcile_confirm_desc()}
        confirmText={m.webhooks_reconcile_confirm_action()}
        isLoading={reconcileMutation.isPending}
        handleConfirm={() => reconcileMutation.mutate()}
      />
    </>
  )
}
