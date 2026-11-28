import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowAction, RowActions } from '@/components/row-actions'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useListPagination } from '@/hooks/use-list-pagination'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table'
import { LogOut, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { type OnlineSession } from '@verluma/contract'

export function SessionsPage() {
  const queryClient = useQueryClient()
  const listPagination = useListPagination()
  const [revokingSession, setRevokingSession] = useState<OnlineSession | null>(null)

  const listQuery = useQuery({
    ...orpc.sessions.list.queryOptions({
      input: { page: listPagination.page, pageSize: listPagination.pageSize },
    }),
    placeholderData: keepPreviousData,
  })

  const revokeMutation = useMutation({
    mutationFn: (id: string) => orpcClient.sessions.revoke({ id }),
    onSuccess: () => {
      toast.success('已强制踢出该在线会话')
      setRevokingSession(null)
      void queryClient.invalidateQueries({ queryKey: orpc.sessions.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  const columns: ColumnDef<OnlineSession>[] = [
    {
      accessorKey: 'userName',
      header: '用户',
      meta: { className: 'min-w-48' },
      cell: ({ row }) => (
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 font-medium">
            <span>{row.original.userName}</span>
            {row.original.isCurrent && <Badge variant="secondary">当前会话</Badge>}
          </div>
          <div className="text-muted-foreground text-xs">
            {row.original.username ?? '未设置登录账号'}
          </div>
        </div>
      ),
    },
    {
      accessorKey: 'ipAddress',
      header: 'IP 地址',
      meta: { className: 'w-36' },
      cell: ({ row }) =>
        row.original.ipAddress ? (
          <CodeValue>{row.original.ipAddress}</CodeValue>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      accessorKey: 'userAgent',
      header: '客户端设备',
      meta: { className: 'w-64' },
      cell: ({ row }) => (
        <span className="text-muted-foreground block max-w-xs truncate text-xs">
          {row.original.userAgent ?? '未知设备'}
        </span>
      ),
    },
    {
      accessorKey: 'expiresAt',
      header: '过期时间',
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time className="text-muted-foreground text-xs tabular-nums">
          {formatDateTime(row.original.expiresAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: '操作',
      meta: { className: 'w-24 text-end' },
      cell: ({ row }) => (
        <RowActions>
          <Can
            permission="session:revoke"
            behavior="disable"
            guard={() =>
              !row.original.isCurrent || '无法在此踢出当前登录会话，请使用左下角退出登录'
            }
          >
            <RowAction
              label="踢出下线"
              icon={LogOut}
              tone="destructive"
              disabled={revokeMutation.isPending}
              onClick={() => setRevokingSession(row.original)}
            />
          </Can>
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
          <Button variant="outline" size="sm" onClick={() => void listQuery.refetch()}>
            <RefreshCw className="size-3.5" />
            刷新列表
          </Button>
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

      <ConfirmDialog
        open={Boolean(revokingSession)}
        onOpenChange={(open) => {
          if (!open) {
            setRevokingSession(null)
          }
        }}
        destructive
        title="确认强制踢出会话"
        desc={`确定要强制下线用户「${revokingSession?.userName ?? ''}」的登录会话吗？对应浏览器将立即失效。`}
        confirmText="确认踢出"
        isLoading={revokeMutation.isPending}
        handleConfirm={() => {
          if (revokingSession) {
            revokeMutation.mutate(revokingSession.id)
          }
        }}
      />
    </>
  )
}
