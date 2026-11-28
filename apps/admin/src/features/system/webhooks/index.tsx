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
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { Eye, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { type WebhookEventStatus, type WebhookEventSummary } from '@verluma/contract'

import { WebhookDetailDrawer } from './webhook-detail-drawer'
import {
  describeProvider,
  isReplayable,
  WEBHOOK_PROVIDER_OPTIONS,
  WEBHOOK_STATUS_META,
  WEBHOOK_STATUS_OPTIONS,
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
      toast.success('已触发手工重放')
      setPendingReplay(null)
      void queryClient.invalidateQueries({ queryKey: orpc.ops.listWebhookEvents.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.ops.getWebhookEventById.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const reconcileMutation = useMutation({
    mutationFn: () => orpcClient.ops.reconcileWebhooks({}),
    onSuccess: (result) => {
      toast.success(`兜底巡检完成，共重新入队 ${result.requeued} 条滞留/失败事件`)
      setReconcileOpen(false)
      void queryClient.invalidateQueries({ queryKey: orpc.ops.listWebhookEvents.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const columns: ColumnDef<WebhookEventSummary>[] = [
    {
      accessorKey: 'provider',
      header: '渠道',
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => <Badge variant="outline">{describeProvider(row.original.provider)}</Badge>,
    },
    {
      accessorKey: 'merchantAccount',
      header: '商户账号',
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
      header: '事件 ID',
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
      header: '状态',
      meta: { className: 'w-24 text-center' },
      cell: ({ row }) => {
        const meta = WEBHOOK_STATUS_META[row.original.status]
        return (
          <StatusBadge tone={WEBHOOK_STATUS_TONES[row.original.status]}>{meta.label}</StatusBadge>
        )
      },
    },
    {
      accessorKey: 'attempts',
      header: '重试次数',
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => <span className="tabular-nums">{row.original.attempts}</span>,
    },
    {
      accessorKey: 'lastError',
      header: '失败摘要',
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
      header: '接收时间',
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.receivedAt)}
        </time>
      ),
    },
    {
      accessorKey: 'processedAt',
      header: '完成时间',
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
      header: '操作',
      meta: { className: 'w-28 text-end' },
      cell: ({ row }) => {
        const replayable = isReplayable(row.original.status)
        return (
          <RowActions>
            <RowAction
              label="查看详情"
              icon={Eye}
              onClick={() => detailDrawer.show(row.original)}
            />
            <Can permission="ops:write">
              <RowAction
                label="手工重放"
                icon={RotateCcw}
                disabled={!replayable}
                disabledReason="仅失败或滞留待处理事件允许重放"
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
              刷新列表
            </Button>
            <Can permission="ops:write">
              <Button size="sm" onClick={() => setReconcileOpen(true)}>
                <ShieldCheck className="size-3.5" />
                执行兜底巡检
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
              placeholder="按事件 ID、渠道、商户或错误摘要搜索..."
              className="sm:w-96"
            />
            <ListFilterSelect<WebhookEventStatus>
              value={status}
              onValueChange={(value) => {
                setStatus(value)
                listPagination.resetPage()
              }}
              options={WEBHOOK_STATUS_OPTIONS}
              allLabel="全部状态"
            />
            <ListFilterSelect<string>
              value={provider}
              onValueChange={(value) => {
                setProvider(value)
                listPagination.resetPage()
              }}
              options={WEBHOOK_PROVIDER_OPTIONS}
              allLabel="全部渠道"
            />
          </>
        }
        isLoading={listQuery.isLoading}
        isRefreshing={listQuery.isFetching && !listQuery.isLoading}
        isError={listQuery.isError}
        onRetry={() => void listQuery.refetch()}
        isEmpty={!listQuery.isLoading && items.length === 0}
        emptyTitle="暂无 Webhook 事件"
        emptyDescription="当前筛选条件下没有匹配的回调事件，可尝试调整筛选条件或执行兜底巡检。"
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
        title="确认手工重放"
        desc={
          pendingReplay
            ? `确定要对事件「${pendingReplay.eventId}」执行手工重放吗？该事件将重新入队并触发下游处理。`
            : ''
        }
        confirmText="确认重放"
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
        title="确认执行兜底巡检"
        desc="将按 FOR UPDATE SKIP LOCKED 捞取滞留或可重试的失败事件并重新入队，确认执行本次巡检吗？"
        confirmText="确认执行"
        isLoading={reconcileMutation.isPending}
        handleConfirm={() => reconcileMutation.mutate()}
      />
    </>
  )
}
